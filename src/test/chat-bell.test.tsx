import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ChatConversation } from "@/lib/chat";
import { ChatBell } from "@/components/ChatBell";
import { MESSENGER_OPEN_EVENT } from "@/lib/messenger";

const conv: ChatConversation = {
  id: "c1",
  kind: "direct",
  title: null,
  avatar_url: null,
  direct_key: "me:u2",
  created_by: "u2",
  created_at: "2026-12-01T10:30:00+06:00",
  updated_at: "2026-12-01T10:30:00+06:00",
  last_message_at: "2026-12-01T10:30:00+06:00",
  participants: [
    {
      conversation_id: "c1",
      user_id: "me",
      role: "member",
      joined_at: "2026-12-01T10:30:00+06:00",
      last_read_at: null,
      muted: false,
    },
    {
      conversation_id: "c1",
      user_id: "u2",
      role: "member",
      joined_at: "2026-12-01T10:30:00+06:00",
      last_read_at: null,
      muted: false,
    },
  ],
  lastMessage: {
    id: "m1",
    conversation_id: "c1",
    sender_id: "u2",
    kind: "text",
    body: "আজকের স্টক এসে গেছে, কাল সকালে ডিলার হাউস থেকে সব শোরুমে পাঠিয়ে দিতে হবে",
    voice_url: null,
    voice_seconds: null,
    file_url: null,
    file_name: null,
    file_size: null,
    reply_to_id: null,
    edited_at: null,
    deleted_at: null,
    created_at: "2026-12-01T10:30:00+06:00",
  },
  unreadCount: 2,
} as unknown as ChatConversation;

vi.mock("@/lib/erp", () => ({
  useMe: () => ({ data: { id: "me", full_name: "Me", email: "me@example.test", roles: [] } }),
}));

vi.mock("@/lib/chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/chat")>();
  return {
    ...actual,
    fetchConversations: async () => [conv],
    fetchUserDirectory: async () => [
      {
        id: "u2",
        name: "Rahim Uddin",
        email: "r@example.test",
        branchName: null,
        roles: [],
        avatarUrl: null,
      },
    ],
  };
});

describe("notification bell panel", () => {
  it("shows a readable wrapping preview and tapping opens the chat", async () => {
    const opened: unknown[] = [];
    const onOpen = (e: Event) => opened.push((e as CustomEvent).detail);
    window.addEventListener(MESSENGER_OPEN_EVENT, onOpen);
    try {
      render(<ChatBell />);
      fireEvent.click(await screen.findByLabelText("Notifications"));
      const preview = await screen.findByText(/আজকের স্টক এসে গেছে/);
      // Wrapping, multi-line preview — not single-line squeezed truncate.
      expect(preview.className).toContain("line-clamp-3");
      expect(preview.className).toContain("break-words");
      expect(preview.className).not.toContain("truncate");
      expect(screen.getByText("Rahim Uddin")).toBeTruthy();
      fireEvent.click(preview);
      expect(opened).toEqual([{ conversationId: "c1", reply: false }]);
    } finally {
      window.removeEventListener(MESSENGER_OPEN_EVENT, onOpen);
    }
  });
});
