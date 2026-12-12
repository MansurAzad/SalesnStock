import { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import type { ChatMessage, ChatParticipant } from "./chat";

/**
 * Realtime for the in-app chat messenger. Follows realtime-money.ts
 * exactly: `supabase.channel(...)`, `removeChannel` on unmount, and a
 * console warning on CHANNEL_ERROR / TIMED_OUT.
 *
 * Realtime honours RLS, so a user only receives rows they may read —
 * but postgres_changes only fires for tables in the `supabase_realtime`
 * publication, which migration 0061 adds chat_messages and
 * chat_conversations to. Until that migration is applied, these hooks
 * subscribe but receive no events.
 *
 * Typing indicator lifetime: a received typing event shows the sender's
 * name for ~3s, then clears (a fresh event restarts the timer).
 */

/** How long one typing event keeps the sender's name visible. */
export const TYPING_VISIBLE_MS = 3000;

/** Coerce a raw realtime row into a ChatMessage (body may be null). */
function toRealtimeMessage(row: Record<string, unknown>): ChatMessage {
  return { ...(row as unknown as ChatMessage), body: (row["body"] as string | null) ?? "" };
}

export interface ChatMessageChangeHandlers {
  /** Edit / soft-delete (deleted_at) of a message in this chat. */
  onUpdate?: (message: ChatMessage) => void;
  /** Hard delete (e.g. clear-history): only the id is guaranteed. */
  onDelete?: (messageId: string) => void;
}

/**
 * Subscribe to message changes in one conversation: INSERT (new),
 * UPDATE (edit / delete-for-everyone soft delete) and DELETE (hard
 * delete / clear history) — M2: without UPDATE/DELETE, an edit or
 * deletion by the other side only appeared after a manual reload.
 * Callbacks are kept in refs so callers can pass fresh closures
 * without resubscribing. No-ops while `conversationId` is null.
 */
export function useChatMessageSubscription(
  conversationId: string | null,
  onMessage: (message: ChatMessage) => void,
  handlers?: ChatMessageChangeHandlers,
): void {
  const onMessageRef = useRef(onMessage);
  onMessageRef.current = onMessage;
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    if (!conversationId) return;
    const channelName = `chat-messages-${conversationId}`;
    const channel = supabase.channel(channelName);
    const filter = `conversation_id=eq.${conversationId}`;
    channel.on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "chat_messages", filter },
      (payload) => {
        onMessageRef.current(toRealtimeMessage(payload.new as Record<string, unknown>));
      },
    );
    channel.on(
      "postgres_changes",
      { event: "UPDATE", schema: "public", table: "chat_messages", filter },
      (payload) => {
        handlersRef.current?.onUpdate?.(toRealtimeMessage(payload.new as Record<string, unknown>));
      },
    );
    channel.on(
      "postgres_changes",
      { event: "DELETE", schema: "public", table: "chat_messages", filter },
      (payload) => {
        const id = (payload.old as { id?: unknown } | null)?.id;
        if (typeof id === "string") handlersRef.current?.onDelete?.(id);
      },
    );
    channel.subscribe((status, err) => {
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        console.warn(`[realtime-chat] ${channelName} ${status}`, err);
      }
    });
    return () => {
      void supabase.removeChannel(channel);
    };
  }, [conversationId]);
}

/**
 * Subscribe to participant-row changes in one conversation (M2):
 * last_read_at moves drive the blue read tick, muted/role/member
 * changes drive the header and mute state. Without this, ticks only
 * updated when the list happened to refetch. INSERT/UPDATE carry
 * the full row; DELETE carries at least the ids.
 */
export function useChatParticipantSubscription(
  conversationId: string | null,
  onParticipant: (participant: ChatParticipant, event: "INSERT" | "UPDATE" | "DELETE") => void,
): void {
  const onParticipantRef = useRef(onParticipant);
  onParticipantRef.current = onParticipant;

  useEffect(() => {
    if (!conversationId) return;
    const channelName = `chat-participants-${conversationId}`;
    const channel = supabase.channel(channelName);
    const filter = `conversation_id=eq.${conversationId}`;
    for (const event of ["INSERT", "UPDATE", "DELETE"] as const) {
      channel.on(
        "postgres_changes",
        { event, schema: "public", table: "chat_participants", filter },
        (payload) => {
          const row = (event === "DELETE" ? payload.old : payload.new) as Record<
            string,
            unknown
          > | null;
          if (!row || typeof row["user_id"] !== "string") return;
          onParticipantRef.current(
            {
              conversation_id: String(row["conversation_id"] ?? conversationId),
              user_id: row["user_id"],
              role: (row["role"] as ChatParticipant["role"]) ?? "member",
              joined_at: String(row["joined_at"] ?? ""),
              last_read_at: (row["last_read_at"] as string | null) ?? null,
              muted: Boolean(row["muted"]),
            },
            event,
          );
        },
      );
    }
    channel.subscribe((status, err) => {
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        console.warn(`[realtime-chat] ${channelName} ${status}`, err);
      }
    });
    return () => {
      void supabase.removeChannel(channel);
    };
  }, [conversationId]);
}

/**
 * Global "something changed" subscription for badges/list (M2): any
 * message INSERT/UPDATE/DELETE I may read, plus MY participant rows
 * (read/mute from another tab or device). The caller refetches
 * (debounced) — payloads are only a wake-up signal, so a missed or
 * partial row can never corrupt the counts. No-ops without myId.
 */
export function useChatListSubscription(myId: string | null, onChange: () => void): void {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    if (!myId) return;
    const channelName = `chat-list-${myId}`;
    const channel = supabase.channel(channelName);
    channel.on("postgres_changes", { event: "*", schema: "public", table: "chat_messages" }, () =>
      onChangeRef.current(),
    );
    channel.on(
      "postgres_changes",
      {
        event: "*",
        schema: "public",
        table: "chat_participants",
        filter: `user_id=eq.${myId}`,
      },
      () => onChangeRef.current(),
    );
    channel.subscribe((status, err) => {
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        console.warn(`[realtime-chat] ${channelName} ${status}`, err);
      }
    });
    return () => {
      void supabase.removeChannel(channel);
    };
  }, [myId]);
}

/**
 * Subscribe to delivery rows for messages I sent (v2 feature 1).
 * `onDelivery` is kept in a ref so the caller can pass a fresh
 * callback without resubscribing. Fires on INSERT into
 * chat_message_deliveries; Realtime honours RLS, so I only receive
 * rows for conversations I participate in. There is no per-message
 * filter (deliveries carry no conversation id) — the caller ignores
 * rows for messages it is not showing.
 */
export function useChatDeliverySubscription(
  onDelivery: (delivery: { message_id: string; user_id: string }) => void,
): void {
  const onDeliveryRef = useRef(onDelivery);
  onDeliveryRef.current = onDelivery;

  useEffect(() => {
    const channel = supabase.channel("chat-deliveries");
    channel.on(
      "postgres_changes",
      {
        event: "INSERT",
        schema: "public",
        table: "chat_message_deliveries",
      },
      (payload) => {
        const row = payload.new as { message_id?: unknown; user_id?: unknown };
        if (typeof row.message_id !== "string" || typeof row.user_id !== "string") return;
        onDeliveryRef.current({ message_id: row.message_id, user_id: row.user_id });
      },
    );
    channel.subscribe((status, err) => {
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        console.warn(`[realtime-chat] chat-deliveries ${status}`, err);
      }
    });
    return () => {
      void supabase.removeChannel(channel);
    };
  }, []);
}
export function useTypingBroadcast(
  conversationId: string | null,
  userId: string | null,
  displayName: string,
): { typingNames: string[]; sendTyping: () => void } {
  const channelRef = useRef<ReturnType<typeof supabase.channel> | null>(null);
  const timersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const [typingByUser, setTypingByUser] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!conversationId) return;
    const channelName = `chat-typing-${conversationId}`;
    const channel = supabase.channel(channelName);
    channelRef.current = channel;
    channel.on("broadcast", { event: "typing" }, ({ payload }) => {
      const senderId = (payload as { userId?: unknown }).userId;
      const senderName = (payload as { name?: unknown }).name;
      if (typeof senderId !== "string" || typeof senderName !== "string") return;
      if (senderId === userId) return;
      const previous = timersRef.current.get(senderId);
      if (previous) clearTimeout(previous);
      setTypingByUser((current) => ({ ...current, [senderId]: senderName }));
      timersRef.current.set(
        senderId,
        setTimeout(() => {
          timersRef.current.delete(senderId);
          setTypingByUser((current) => {
            const next = { ...current };
            delete next[senderId];
            return next;
          });
        }, TYPING_VISIBLE_MS),
      );
    });
    channel.subscribe((status, err) => {
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        console.warn(`[realtime-chat] ${channelName} ${status}`, err);
      }
    });
    return () => {
      for (const timer of timersRef.current.values()) clearTimeout(timer);
      timersRef.current.clear();
      setTypingByUser({});
      channelRef.current = null;
      void supabase.removeChannel(channel);
    };
  }, [conversationId, userId]);

  const sendTyping = useCallback(() => {
    if (!conversationId || !userId) return;
    void channelRef.current?.send({
      type: "broadcast",
      event: "typing",
      payload: { userId, name: displayName },
    });
  }, [conversationId, userId, displayName]);

  return { typingNames: Object.values(typingByUser), sendTyping };
}

/**
 * Who is online in chat, over the shared presence channel
 * 'chat-presence'. Tracks { user_id, name, online_at } for me and
 * returns the set of user ids currently present. No-ops (empty set)
 * while `myUserId` is null.
 */
export function useChatPresence(
  myUserId: string | null,
  displayName: string,
): { onlineUserIds: Set<string> } {
  const [onlineUserIds, setOnlineUserIds] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (!myUserId) return;
    const channel = supabase.channel("chat-presence", {
      config: { presence: { key: myUserId } },
    });
    const syncOnline = () => {
      const state = channel.presenceState();
      const ids = new Set<string>();
      for (const states of Object.values(state)) {
        for (const presence of states as { user_id?: unknown }[]) {
          if (typeof presence.user_id === "string") ids.add(presence.user_id);
        }
      }
      setOnlineUserIds(ids);
    };
    channel.on("presence", { event: "sync" }, syncOnline);
    channel.subscribe((status, err) => {
      if (status === "SUBSCRIBED") {
        void channel.track({
          user_id: myUserId,
          name: displayName,
          online_at: new Date().toISOString(),
        });
      } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        console.warn(`[realtime-chat] chat-presence ${status}`, err);
      }
    });
    return () => {
      void supabase.removeChannel(channel);
    };
  }, [myUserId, displayName]);

  return { onlineUserIds };
}
