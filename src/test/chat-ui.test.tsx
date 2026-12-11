import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ChatConversation, ChatMessage, ChatUser } from "@/lib/chat";
import { ChatList } from "@/components/ChatList";
import { VoiceBubble } from "@/components/VoiceBubble";

// VoiceBubble fetches a signed URL for the private bucket — no network
// in tests. ChatList only uses the pure helpers from @/lib/chat, so it
// needs no mock at all.
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    storage: {
      from: () => ({
        createSignedUrl: async () => ({
          data: { signedUrl: "https://example.test/voice.webm" },
          error: null,
        }),
      }),
    },
  },
}));

const user = (over: Partial<ChatUser> = {}): ChatUser => ({
  id: "u2",
  name: "Rahim Uddin",
  email: "rahim@example.test",
  branchName: "Xiaomi Showroom",
  roles: ["sales"],
  avatarUrl: null,
  ...over,
});

const conv = (over: Partial<ChatConversation> = {}): ChatConversation => ({
  id: "c1",
  kind: "direct",
  title: null,
  avatar_url: null,
  direct_key: "me:u2",
  created_by: "u2",
  created_at: "2026-11-30T09:00:00+06:00",
  updated_at: "2026-12-01T10:30:00+06:00",
  last_message_at: "2026-12-01T10:30:00+06:00",
  participants: [
    {
      conversation_id: "c1",
      user_id: "me",
      role: "member",
      joined_at: "2026-11-30T09:00:00+06:00",
      last_read_at: null,
      muted: false,
    },
    {
      conversation_id: "c1",
      user_id: "u2",
      role: "member",
      joined_at: "2026-11-30T09:00:00+06:00",
      last_read_at: null,
      muted: false,
    },
  ],
  lastMessage: {
    id: "m1",
    conversation_id: "c1",
    sender_id: "u2",
    kind: "text",
    body: "Hello there, how are you?",
    voice_url: null,
    voice_seconds: null,
    file_url: null,
    file_name: null,
    file_size: null,
    reply_to: null,
    created_at: "2026-12-01T10:30:00+06:00",
    edited_at: null,
    deleted_at: null,
  },
  unreadCount: 3,
  ...over,
});

const voiceMsg = (over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: "m9",
  conversation_id: "c1",
  sender_id: "u2",
  kind: "voice",
  body: "",
  voice_url: "c1/abc.webm",
  voice_seconds: 65,
  file_url: null,
  file_name: null,
  file_size: null,
  reply_to: null,
  created_at: "2026-12-01T10:31:00+06:00",
  edited_at: null,
  deleted_at: null,
  ...over,
});

describe("ChatList", () => {
  const usersById = new Map([["u2", user()]]);

  it("shows the other person's name, preview, Dhaka time and unread badge", () => {
    render(
      <ChatList
        conversations={[conv()]}
        myId="me"
        usersById={usersById}
        loading={false}
        error={null}
        onSelect={vi.fn()}
        onNewChat={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    expect(screen.getByText("Rahim Uddin")).toBeInTheDocument();
    expect(screen.getByText("Hello there, how are you?")).toBeInTheDocument();
    // Past date, so formatChatTime renders date + time in Dhaka time.
    expect(screen.getByText("1 Dec 2026, 10:30")).toBeInTheDocument();
    expect(screen.getByText("3")).toBeInTheDocument();
  });

  it("shows a group title and a voice preview with its duration", () => {
    const group = conv({
      id: "c2",
      kind: "group",
      title: "Shop team",
      direct_key: null,
      participants: [],
      lastMessage: voiceMsg({ conversation_id: "c2" }),
      unreadCount: 0,
      last_message_at: "2026-12-01T10:31:00+06:00",
    });
    render(
      <ChatList
        conversations={[group]}
        myId="me"
        usersById={usersById}
        loading={false}
        error={null}
        onSelect={vi.fn()}
        onNewChat={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    expect(screen.getByText("Shop team")).toBeInTheDocument();
    expect(screen.getByText("Voice message • 1:05")).toBeInTheDocument();
  });

  it("shows the deleted placeholder instead of the message body", () => {
    const deleted = conv({
      lastMessage: {
        id: "m2",
        conversation_id: "c1",
        sender_id: "u2",
        kind: "text",
        body: "secret",
        voice_url: null,
        voice_seconds: null,
        file_url: null,
        file_name: null,
        file_size: null,
        reply_to: null,
        created_at: "2026-12-01T10:30:00+06:00",
        edited_at: null,
        deleted_at: "2026-12-01T10:35:00+06:00",
      },
    });
    render(
      <ChatList
        conversations={[deleted]}
        myId="me"
        usersById={usersById}
        loading={false}
        error={null}
        onSelect={vi.fn()}
        onNewChat={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    expect(screen.getByText("This message was deleted")).toBeInTheDocument();
    expect(screen.queryByText("secret")).not.toBeInTheDocument();
  });

  it("calls onSelect with the conversation when a row is tapped", () => {
    const onSelect = vi.fn();
    const direct = conv();
    render(
      <ChatList
        conversations={[direct]}
        myId="me"
        usersById={usersById}
        loading={false}
        error={null}
        onSelect={onSelect}
        onNewChat={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Rahim Uddin/ }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(direct);
  });

  it("shows the empty state with a new-chat button", () => {
    const onNewChat = vi.fn();
    render(
      <ChatList
        conversations={[]}
        myId="me"
        usersById={usersById}
        loading={false}
        error={null}
        onSelect={vi.fn()}
        onNewChat={onNewChat}
        onRetry={vi.fn()}
      />,
    );
    expect(screen.getByText("No chats yet")).toBeInTheDocument();
    // Header and empty-state body both offer "New chat"; take the body one.
    const buttons = screen.getAllByRole("button", { name: "New chat" });
    const bodyButton = buttons[buttons.length - 1];
    expect(bodyButton).toBeDefined();
    fireEvent.click(bodyButton!);
    expect(onNewChat).toHaveBeenCalledTimes(1);
  });
});

describe("VoiceBubble", () => {
  it("shows the recorded duration as m:ss", () => {
    render(<VoiceBubble message={voiceMsg()} />);
    expect(screen.getByText("0:00 / 1:05")).toBeInTheDocument();
  });

  it("shows the deleted placeholder for a deleted voice message", () => {
    render(
      <VoiceBubble
        message={voiceMsg({ deleted_at: "2026-12-01T10:40:00+06:00", voice_url: null })}
      />,
    );
    expect(screen.getByText("This message was deleted")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /voice message/i })).not.toBeInTheDocument();
  });
});
