import { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import type { ChatMessage } from "./chat";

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

/**
 * Subscribe to new messages in one conversation. `onMessage` is kept in
 * a ref so the caller can pass a fresh callback without resubscribing.
 * No-ops while `conversationId` is null.
 */
export function useChatMessageSubscription(
  conversationId: string | null,
  onMessage: (message: ChatMessage) => void,
): void {
  const onMessageRef = useRef(onMessage);
  onMessageRef.current = onMessage;

  useEffect(() => {
    if (!conversationId) return;
    const channelName = `chat-messages-${conversationId}`;
    const channel = supabase.channel(channelName);
    channel.on(
      "postgres_changes",
      {
        event: "INSERT",
        schema: "public",
        table: "chat_messages",
        filter: `conversation_id=eq.${conversationId}`,
      },
      (payload) => {
        onMessageRef.current(payload.new as ChatMessage);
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
