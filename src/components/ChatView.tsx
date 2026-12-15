import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  CheckCheck,
  ChevronLeft,
  Info,
  MoreHorizontal,
  MoreVertical,
  Pencil,
  Phone,
  Reply,
  Trash2,
  Video,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import {
  ChatStorageCleanupError,
  clearChatHistory,
  compareMessages,
  deleteMessageForEveryone,
  editMessage,
  fetchDeliveries,
  fetchMessages,
  fetchPresence,
  formatChatTime,
  formatLastSeen,
  isLastSeenFresh,
  markConversationRead,
  markMessagesDelivered,
  messageTick,
  sendTextMessage,
  sendVoiceMessage,
  setConversationMuted,
  uploadMedia,
  type ChatConversation,
  type ChatMessage,
  type ChatParticipant,
  type ChatUser,
} from "@/lib/chat";
import {
  useChatDeliverySubscription,
  useChatMessageSubscription,
  useChatParticipantSubscription,
  useTypingBroadcast,
} from "@/lib/realtime-chat";
import { useT } from "@/lib/i18n";
import { startChatCall } from "@/lib/messenger";
import { ChatComposer, type ReplyTarget } from "./ChatComposer";
import { VoiceBubble } from "./VoiceBubble";
import { MediaBubble } from "./MediaBubble";
import { ChatAvatar, chatTitle } from "./ChatList";
import { UserAvatar } from "./UserAvatar";

const PAGE_SIZE = 50;

/**
 * One open conversation: message history, realtime appends, typing
 * indicator, reply + delete-for-everyone, voice playback, media,
 * message editing, delivery ticks and last-seen.
 *
 * Ticks (v2): a single tick means the message was sent. A double
 * grey tick means at least one other participant received it (a
 * chat_message_deliveries row — written when their client got the
 * message over Realtime or loaded it). A double BLUE tick means
 * EVERY other participant's last_read_at has passed the message
 * time. Groups need ALL readers, not just one. Direct chats have
 * exactly one other participant, so the distinction collapses.
 *
 * Last seen (v2): the direct-chat header shows "Online" when the
 * other side is on presence or their last_seen_at is fresh (within
 * ~2 minutes), else "Last seen …". Never shown for group chats.
 */
export function ChatView({
  conversation,
  myId,
  myName,
  isSuperAdmin,
  usersById,
  onlineUserIds,
  onBack,
  onOpenGroupInfo,
  onConversationChanged,
  onClose,
  focusComposer,
}: {
  conversation: ChatConversation;
  myId: string;
  myName: string;
  isSuperAdmin: boolean;
  usersById: Map<string, ChatUser>;
  onlineUserIds: Set<string>;
  onBack: () => void;
  onOpenGroupInfo: () => void;
  onConversationChanged: () => void;
  onClose?: () => void;
  /** Notification "Reply" action: focus the composer on open. */
  focusComposer?: boolean;
}) {
  const { t, lang } = useT();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [replyTo, setReplyTo] = useState<ReplyTarget | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [deliveries, setDeliveries] = useState<Map<string, Set<string>>>(new Map());
  // Participants are live state (M2): read ticks follow the other
  // side's last_read_at over Realtime, not just the prop snapshot.
  const [participants, setParticipants] = useState<ChatParticipant[]>(
    conversation.participants ?? [],
  );
  useEffect(() => {
    // Merge with local state: a list fetch that started before a
    // realtime last_read_at update must not regress the read tick.
    setParticipants((current) => {
      const incoming = conversation.participants ?? [];
      if (current.length === 0) return incoming;
      const localById = new Map(current.map((p) => [p.user_id, p]));
      return incoming.map((p) => {
        const local = localById.get(p.user_id);
        if (!local) return p;
        const lastRead =
          local.last_read_at && (!p.last_read_at || local.last_read_at > p.last_read_at)
            ? local.last_read_at
            : p.last_read_at;
        return { ...p, last_read_at: lastRead };
      });
    });
  }, [conversation.id, conversation.participants]);
  const [otherLastSeen, setOtherLastSeen] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const nearBottomRef = useRef(true);
  const lastTypingRef = useRef(0);
  const messageIdsRef = useRef<Set<string>>(new Set());

  const title = chatTitle(conversation, myId, usersById, t("Chat"));
  const isGroup = conversation.kind === "group";
  const otherId = isGroup
    ? null
    : ((conversation.participants ?? []).find((p) => p.user_id !== myId)?.user_id ?? null);
  const otherOnline = otherId !== null && onlineUserIds.has(otherId);
  const myMuted = participants.find((p) => p.user_id === myId)?.muted ?? false;

  const mergeDeliveries = useCallback(
    (rows: readonly { message_id: string; user_id: string }[]) => {
      if (rows.length === 0) return;
      setDeliveries((current) => {
        const next = new Map(current);
        for (const row of rows) {
          const set = new Set(next.get(row.message_id) ?? []);
          set.add(row.user_id);
          next.set(row.message_id, set);
        }
        return next;
      });
    },
    [],
  );

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  const markRead = useCallback(() => {
    void markConversationRead(conversation.id).catch(() => {
      // Badge clears on the next list refresh anyway.
    });
  }, [conversation.id]);

  // Delivered: my client has these messages, so their senders may
  // tick them delivered. Best-effort — a failure must never break
  // the chat, and the tick is only a hint.
  const markDelivered = useCallback(
    (rows: readonly ChatMessage[]) => {
      const ids = rows
        .filter((m) => m.sender_id !== myId && !m.deleted_at && m.kind !== "call")
        .map((m) => m.id);
      if (ids.length === 0) return;
      void markMessagesDelivered(ids).catch(() => {});
    },
    [myId],
  );

  const loadDeliveries = useCallback(async (rows: readonly ChatMessage[]) => {
    if (rows.length === 0) return;
    try {
      const map = await fetchDeliveries(rows.map((m) => m.id));
      setDeliveries((current) => {
        // Union, never replace: a delivery that arrived over
        // Realtime while this fetch was in flight must survive it.
        const next = new Map(current);
        for (const [id, users] of map) {
          const merged = new Set(next.get(id) ?? []);
          for (const user of users) merged.add(user);
          next.set(id, merged);
        }
        return next;
      });
    } catch {
      // Ticks stay on "sent" until the next refresh.
    }
  }, []);

  // Open: load the page, mark read, clear the badge.
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setReplyTo(null);
    setMenuFor(null);
    setHasMore(false);
    setDeliveries(new Map());
    setOtherLastSeen(null);
    void fetchMessages(conversation.id, { limit: PAGE_SIZE })
      .then((rows) => {
        if (cancelled) return;
        // Merge, never blindly replace (M2): a message that arrived
        // over Realtime while this fetch was in flight is not in
        // `rows` yet and must not vanish until the next reload.
        setMessages((current) => {
          const byId = new Map(rows.map((m) => [m.id, m]));
          for (const m of current) if (!byId.has(m.id)) byId.set(m.id, m);
          const merged = [...byId.values()].sort(compareMessages);
          messageIdsRef.current = new Set(merged.map((m) => m.id));
          return merged;
        });
        setHasMore(rows.length === PAGE_SIZE);
        setLoading(false);
        requestAnimationFrame(scrollToBottom);
        void loadDeliveries(rows);
        markDelivered(rows);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : t("Could not load messages"));
        setLoading(false);
      });
    markRead();
    onConversationChanged();
    return () => {
      cancelled = true;
    };
    // Re-run only when the conversation itself changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversation.id]);

  // Last-seen for direct chats only: fetch the other side's stamp,
  // and re-read it every minute while the chat is open so a "last
  // seen" line does not go stale. Groups never fetch or show it.
  useEffect(() => {
    if (!otherId) return;
    let cancelled = false;
    const load = () => {
      void fetchPresence([otherId])
        .then((map) => {
          if (!cancelled) setOtherLastSeen(map.get(otherId)?.last_seen_at ?? null);
        })
        .catch(() => {
          // Header shows nothing instead of a stale time.
        });
    };
    load();
    const id = setInterval(load, 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [otherId, conversation.id]);

  const appendMessage = useCallback(
    (msg: ChatMessage) => {
      setMessages((current) => {
        if (current.some((m) => m.id === msg.id)) return current;
        messageIdsRef.current = new Set([...messageIdsRef.current, msg.id]);
        return [...current, msg].sort(compareMessages);
      });
      if (msg.sender_id !== myId) {
        markDelivered([msg]);
        markRead();
        onConversationChanged();
      }
      if (nearBottomRef.current || msg.sender_id === myId) {
        requestAnimationFrame(scrollToBottom);
      }
    },
    [myId, markRead, markDelivered, onConversationChanged, scrollToBottom],
  );

  useChatMessageSubscription(conversation.id, appendMessage, {
    // Edit / delete-for-everyone by the other side (M2).
    onUpdate: (updated) => {
      setMessages((current) =>
        current.some((m) => m.id === updated.id)
          ? current.map((m) => (m.id === updated.id ? { ...m, ...updated } : m))
          : current,
      );
      onConversationChanged();
    },
    // Hard delete / clear history (M2).
    onDelete: (messageId) => {
      setMessages((current) => current.filter((m) => m.id !== messageId));
      messageIdsRef.current.delete(messageId);
      onConversationChanged();
    },
  });

  // Read ticks + mute/member changes follow participant rows (M2).
  useChatParticipantSubscription(
    conversation.id,
    useCallback((participant: ChatParticipant, event: "INSERT" | "UPDATE" | "DELETE") => {
      setParticipants((current) => {
        if (event === "DELETE") return current.filter((p) => p.user_id !== participant.user_id);
        return current.some((p) => p.user_id === participant.user_id)
          ? current.map((p) => (p.user_id === participant.user_id ? { ...p, ...participant } : p))
          : [...current, participant];
      });
    }, []),
  );

  // A delivery row for one of my messages: merge it if the message
  // is on screen (rows for other conversations are ignored).
  useChatDeliverySubscription(
    useCallback(
      (row: { message_id: string; user_id: string }) => {
        if (row.user_id === myId) return;
        if (!messageIdsRef.current.has(row.message_id)) return;
        mergeDeliveries([row]);
      },
      [myId, mergeDeliveries],
    ),
  );

  const { typingNames, sendTyping } = useTypingBroadcast(conversation.id, myId, myName);
  const onTyping = useCallback(() => {
    const now = Date.now();
    if (now - lastTypingRef.current < 2000) return;
    lastTypingRef.current = now;
    sendTyping();
  }, [sendTyping]);

  const loadOlder = async () => {
    const oldest = messages[0];
    if (!oldest || loadingMore) return;
    setLoadingMore(true);
    try {
      const older = await fetchMessages(conversation.id, {
        before: oldest.created_at,
        beforeId: oldest.id,
        limit: PAGE_SIZE,
      });
      setHasMore(older.length === PAGE_SIZE);
      setMessages((current) => {
        const byId = new Map(current.map((m) => [m.id, m]));
        for (const m of older) if (!byId.has(m.id)) byId.set(m.id, m);
        return [...byId.values()].sort(compareMessages);
      });
      messageIdsRef.current = new Set([...older.map((m) => m.id), ...messageIdsRef.current]);
      void loadDeliveries(older);
      markDelivered(older);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("Could not load messages"));
    } finally {
      setLoadingMore(false);
    }
  };

  const sendText = async (body: string) => {
    const sent = await sendTextMessage(conversation.id, body, replyTo ? replyTo.id : null);
    setReplyTo(null);
    appendMessage(sent);
    onConversationChanged();
  };

  const sendVoice = async (blob: Blob, seconds: number) => {
    const sent = await sendVoiceMessage(conversation.id, blob, seconds);
    appendMessage(sent);
    onConversationChanged();
  };

  const sendMedia = async (file: File) => {
    const sent = await uploadMedia(conversation.id, file);
    appendMessage(sent);
    onConversationChanged();
  };

  const deleteMessage = async (msg: ChatMessage) => {
    setMenuFor(null);
    if (!window.confirm(t("Delete this message for everyone?"))) return;
    const applyDeleted = () => {
      setMessages((current) =>
        current.map((m) =>
          m.id === msg.id
            ? {
                ...m,
                deleted_at: new Date().toISOString(),
                body: "",
                voice_url: null,
                file_url: null,
                file_name: null,
                file_size: null,
              }
            : m,
        ),
      );
      onConversationChanged();
    };
    try {
      await deleteMessageForEveryone(msg.id);
      applyDeleted();
    } catch (e) {
      // H7: row deleted, stored file orphaned — show the deletion
      // AND surface the cleanup failure.
      if (e instanceof ChatStorageCleanupError) applyDeleted();
      setError(e instanceof Error ? e.message : t("Could not delete the message"));
    }
  };

  const clearHistory = async () => {
    setHeaderMenuOpen(false);
    if (!window.confirm(t("Clear all messages in this chat for everyone? This cannot be undone.")))
      return;
    const applyCleared = () => {
      setMessages([]);
      messageIdsRef.current = new Set();
      setHasMore(false);
      setDeliveries(new Map());
      onConversationChanged();
    };
    try {
      await clearChatHistory(conversation.id);
      applyCleared();
    } catch (e) {
      if (e instanceof ChatStorageCleanupError) applyCleared();
      setError(e instanceof Error ? e.message : t("Could not clear the chat history"));
    }
  };

  const saveEdit = async (msg: ChatMessage) => {
    const text = editText.trim();
    if (!text || text === msg.body) {
      setEditingId(null);
      return;
    }
    try {
      const updated = await editMessage(msg.id, text);
      setMessages((current) =>
        current.map((m) =>
          m.id === msg.id ? { ...m, body: updated.body, edited_at: updated.edited_at } : m,
        ),
      );
      setEditingId(null);
      onConversationChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : t("Could not edit the message"));
    }
  };

  const toggleMute = async () => {
    setHeaderMenuOpen(false);
    try {
      await setConversationMuted(conversation.id, !myMuted);
      onConversationChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : t("Could not change the mute setting"));
    }
  };

  const replyPreviewFor = (msg: ChatMessage): string => {
    if (msg.deleted_at) return t("This message was deleted");
    if (msg.kind === "voice") return t("Voice message");
    if (msg.kind === "image") return t("Photo");
    if (msg.kind === "file") return msg.file_name ?? t("File");
    if (msg.kind === "call") return msg.body;
    const text = msg.body.trim();
    return text.length > 60 ? `${text.slice(0, 60).trimEnd()}…` : text;
  };

  const tickFor = (msg: ChatMessage) => messageTick(msg, myId, participants, deliveries);

  const typingLine =
    typingNames.length === 1
      ? `${typingNames[0]} ${t("is typing…")}`
      : typingNames.length > 1
        ? `${typingNames.join(", ")} ${t("are typing…")}`
        : null;

  const lastSeenSuffix = otherId && !isGroup ? formatLastSeen(otherLastSeen, lang) : null;
  const headerStatus = isGroup
    ? `${participants.length} ${t("members")}`
    : otherOnline || isLastSeenFresh(otherLastSeen)
      ? t("Online")
      : lastSeenSuffix
        ? lastSeenSuffix.startsWith("today at")
          ? `${t("Last seen today at")} ${lastSeenSuffix.slice("today at ".length)}`
          : `${t("Last seen")} ${lastSeenSuffix}`
        : "";

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b px-2 py-2">
        <button
          type="button"
          onClick={onBack}
          aria-label={t("Back")}
          className="rounded-md p-2 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ChevronLeft className="h-5 w-5" />
        </button>
        <ChatAvatar
          conversation={conversation}
          myId={myId}
          usersById={usersById}
          className="h-10 w-10"
        />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold">{title}</div>
          <div className="truncate text-xs text-muted-foreground">{headerStatus}</div>
        </div>
        {!isGroup && otherId && (
          <>
            <button
              type="button"
              onClick={() =>
                startChatCall(
                  conversation.id,
                  title,
                  otherId ? usersById.get(otherId)?.avatarUrl : null,
                  "video",
                )
              }
              aria-label={t("Video call")}
              title={t("Video call")}
              className="rounded-full bg-emerald-600 p-2.5 text-white shadow-sm transition-transform hover:bg-emerald-500 active:scale-95"
            >
              <Video className="h-5 w-5" />
            </button>
            <button
              type="button"
              onClick={() =>
                startChatCall(
                  conversation.id,
                  title,
                  otherId ? usersById.get(otherId)?.avatarUrl : null,
                  "audio",
                )
              }
              aria-label={t("Audio call")}
              title={t("Audio call")}
              className="rounded-full bg-emerald-600 p-2.5 text-white shadow-sm transition-transform hover:bg-emerald-500 active:scale-95"
            >
              <Phone className="h-5 w-5" />
            </button>
          </>
        )}
        {!isGroup && (
          <span className="relative">
            <button
              type="button"
              onClick={() => setHeaderMenuOpen((o) => !o)}
              aria-label={t("Chat options")}
              aria-expanded={headerMenuOpen}
              className="rounded-md p-2 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <MoreVertical className="h-5 w-5" />
            </button>
            {headerMenuOpen && (
              <>
                <span
                  className="fixed inset-0 z-10"
                  onClick={() => setHeaderMenuOpen(false)}
                  aria-hidden
                />
                <span className="absolute top-10 right-0 z-20 flex w-52 flex-col gap-1 rounded-md border bg-card p-1 shadow-lg">
                  <button
                    type="button"
                    onClick={() => void toggleMute()}
                    className="flex items-center gap-2 rounded px-2 py-2 text-left text-sm font-semibold hover:bg-accent"
                  >
                    {myMuted ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4" />}
                    {myMuted ? t("Unmute conversation") : t("Mute conversation")}
                  </button>
                  {isSuperAdmin && (
                    <button
                      type="button"
                      onClick={() => void clearHistory()}
                      className="flex items-center gap-2 rounded px-2 py-2 text-left text-sm font-semibold text-destructive hover:bg-destructive/10"
                    >
                      <Trash2 className="h-4 w-4" /> {t("Clear chat history")}
                    </button>
                  )}
                </span>
              </>
            )}
          </span>
        )}
        {isGroup && isSuperAdmin && (
          <span className="relative">
            <button
              type="button"
              onClick={() => setHeaderMenuOpen((o) => !o)}
              aria-label={t("Chat options")}
              aria-expanded={headerMenuOpen}
              className="rounded-md p-2 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <MoreVertical className="h-5 w-5" />
            </button>
            {headerMenuOpen && (
              <>
                <span
                  className="fixed inset-0 z-10"
                  onClick={() => setHeaderMenuOpen(false)}
                  aria-hidden
                />
                <span className="absolute top-10 right-0 z-20 flex w-52 flex-col gap-1 rounded-md border bg-card p-1 shadow-lg">
                  <button
                    type="button"
                    onClick={() => void clearHistory()}
                    className="flex items-center gap-2 rounded px-2 py-2 text-left text-sm font-semibold text-destructive hover:bg-destructive/10"
                  >
                    <Trash2 className="h-4 w-4" /> {t("Clear chat history")}
                  </button>
                </span>
              </>
            )}
          </span>
        )}
        {isGroup && (
          <button
            type="button"
            onClick={onOpenGroupInfo}
            aria-label={t("Group info")}
            className="rounded-md p-2 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <Info className="h-5 w-5" />
          </button>
        )}
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label={t("Close")}
            className="rounded-md p-2 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="h-5 w-5" />
          </button>
        )}
      </div>

      <div
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
        }}
        className="min-h-0 flex-1 overflow-y-auto px-3 py-3"
      >
        {loading ? (
          <p className="py-16 text-center text-sm text-muted-foreground">{t("Loading…")}</p>
        ) : error && messages.length === 0 ? (
          <div className="py-16 text-center">
            <p className="text-sm font-semibold">{error}</p>
            <button
              type="button"
              onClick={() => {
                setError(null);
                setLoading(true);
                void fetchMessages(conversation.id, { limit: PAGE_SIZE })
                  .then((rows) => {
                    setMessages(rows);
                    messageIdsRef.current = new Set(rows.map((m) => m.id));
                    setHasMore(rows.length === PAGE_SIZE);
                    setLoading(false);
                    requestAnimationFrame(scrollToBottom);
                    void loadDeliveries(rows);
                    markDelivered(rows);
                  })
                  .catch((e: unknown) => {
                    setError(e instanceof Error ? e.message : t("Could not load messages"));
                    setLoading(false);
                  });
              }}
              className="mt-3 rounded-md border px-3 py-1.5 text-sm font-semibold hover:bg-accent"
            >
              {t("Try again")}
            </button>
          </div>
        ) : messages.length === 0 ? (
          <p className="py-16 text-center text-sm text-muted-foreground">{t("No messages yet")}</p>
        ) : (
          <>
            {hasMore && (
              <div className="mb-3 text-center">
                <button
                  type="button"
                  onClick={() => void loadOlder()}
                  disabled={loadingMore}
                  className="rounded-md border px-3 py-1.5 text-xs font-semibold hover:bg-accent disabled:opacity-50"
                >
                  {loadingMore ? t("Loading…") : t("Load older messages")}
                </button>
              </div>
            )}
            <ul className="space-y-2">
              {messages.map((msg) => {
                if (msg.kind === "call" && !msg.deleted_at) {
                  // Call-log entry (migration 0082): centered pill,
                  // no bubble, ticks or actions — it is a record,
                  // not a message someone sent.
                  return (
                    <li key={msg.id} className="flex justify-center">
                      <span className="rounded-full bg-accent px-3 py-1 text-xs font-semibold text-accent-foreground">
                        {msg.body}
                        <span className="ml-2 font-normal opacity-70">
                          {formatChatTime(msg.created_at, lang)}
                        </span>
                      </span>
                    </li>
                  );
                }
                const mine = msg.sender_id === myId;
                const senderName =
                  usersById.get(msg.sender_id)?.name ?? (mine ? myName : t("Unknown"));
                const replied = msg.reply_to
                  ? messages.find((m) => m.id === msg.reply_to)
                  : undefined;
                const tick = tickFor(msg);
                const editing = editingId === msg.id;
                return (
                  <li key={msg.id} className={`flex ${mine ? "justify-end" : "justify-start"}`}>
                    {isGroup && !mine && (
                      <UserAvatar
                        name={senderName}
                        avatarPath={usersById.get(msg.sender_id)?.avatarUrl}
                        className="mt-4 mr-1.5 h-7 w-7"
                        textClassName="text-[10px]"
                      />
                    )}
                    <div
                      className={`max-w-[80%] ${mine ? "items-end" : "items-start"} flex flex-col`}
                    >
                      {isGroup && !mine && (
                        <span className="mb-0.5 px-1 text-xs font-semibold text-muted-foreground">
                          {senderName}
                        </span>
                      )}
                      <div
                        className={`relative rounded-2xl px-3 py-2 text-sm break-words ${
                          mine
                            ? "rounded-br-sm bg-primary text-primary-foreground"
                            : "rounded-bl-sm bg-accent text-accent-foreground"
                        }`}
                      >
                        {replied && (
                          <div
                            className={`mb-1.5 rounded-md px-2 py-1 text-xs ${
                              mine ? "bg-primary-foreground/15" : "bg-background/60"
                            }`}
                          >
                            <span className="font-semibold">
                              {usersById.get(replied.sender_id)?.name ??
                                (replied.sender_id === myId ? myName : t("Unknown"))}
                            </span>
                            <span className="opacity-80"> · {replyPreviewFor(replied)}</span>
                          </div>
                        )}
                        {msg.deleted_at ? (
                          <p className="italic opacity-70">{t("This message was deleted")}</p>
                        ) : editing ? (
                          <span className="block min-w-44">
                            <textarea
                              value={editText}
                              onChange={(e) => setEditText(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" && !e.shiftKey) {
                                  e.preventDefault();
                                  void saveEdit(msg);
                                }
                                if (e.key === "Escape") setEditingId(null);
                              }}
                              rows={2}
                              maxLength={4000}
                              aria-label={t("Edit message")}
                              autoFocus
                              className="w-full resize-none rounded-md border bg-background px-2 py-1.5 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            />
                            <span className="mt-1 flex justify-end gap-1">
                              <button
                                type="button"
                                onClick={() => setEditingId(null)}
                                className="rounded px-2 py-1 text-xs font-semibold hover:bg-accent"
                              >
                                {t("Cancel")}
                              </button>
                              <button
                                type="button"
                                onClick={() => void saveEdit(msg)}
                                disabled={editText.trim().length === 0}
                                className="rounded bg-primary px-2 py-1 text-xs font-semibold text-primary-foreground disabled:opacity-40"
                              >
                                {t("Save")}
                              </button>
                            </span>
                          </span>
                        ) : msg.kind === "voice" ? (
                          <VoiceBubble message={msg} />
                        ) : msg.kind === "image" || msg.kind === "file" ? (
                          <MediaBubble message={msg} />
                        ) : (
                          <p className="whitespace-pre-wrap">{msg.body}</p>
                        )}
                        {!editing && (
                          <div
                            className={`mt-1 flex items-center justify-end gap-1 text-[11px] ${
                              mine ? "text-primary-foreground/70" : "text-muted-foreground"
                            }`}
                          >
                            {msg.edited_at && <span className="italic">{t("Edited")}</span>}
                            <span>{formatChatTime(msg.created_at, lang)}</span>
                            {mine && !msg.deleted_at && (
                              <span
                                aria-label={
                                  tick === "read"
                                    ? t("Read")
                                    : tick === "delivered"
                                      ? t("Delivered")
                                      : t("Sent")
                                }
                              >
                                {tick === "read" ? (
                                  <CheckCheck className="h-3.5 w-3.5 text-sky-400" />
                                ) : tick === "delivered" ? (
                                  <CheckCheck className="h-3.5 w-3.5" />
                                ) : (
                                  <Check className="h-3.5 w-3.5" />
                                )}
                              </span>
                            )}
                          </div>
                        )}
                        {!msg.deleted_at && !editing && (
                          <button
                            type="button"
                            onClick={() => setMenuFor(menuFor === msg.id ? null : msg.id)}
                            aria-label={t("Message actions")}
                            aria-expanded={menuFor === msg.id}
                            className={`absolute top-1 ${mine ? "-left-9" : "-right-9"} rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground`}
                          >
                            <MoreHorizontal className="h-4 w-4" />
                          </button>
                        )}
                      </div>
                      {menuFor === msg.id && !msg.deleted_at && !editing && (
                        <div className="mt-1 flex gap-1 rounded-md border bg-card p-1 shadow-sm">
                          <button
                            type="button"
                            onClick={() => {
                              setReplyTo({
                                id: msg.id,
                                senderName,
                                preview: replyPreviewFor(msg),
                              });
                              setMenuFor(null);
                            }}
                            className="flex items-center gap-1 rounded px-2 py-1 text-xs font-semibold hover:bg-accent"
                          >
                            <Reply className="h-3.5 w-3.5" /> {t("Reply")}
                          </button>
                          {mine && msg.kind === "text" && (
                            <button
                              type="button"
                              onClick={() => {
                                setEditText(msg.body);
                                setEditingId(msg.id);
                                setMenuFor(null);
                              }}
                              className="flex items-center gap-1 rounded px-2 py-1 text-xs font-semibold hover:bg-accent"
                            >
                              <Pencil className="h-3.5 w-3.5" /> {t("Edit")}
                            </button>
                          )}
                          {mine && (
                            <button
                              type="button"
                              onClick={() => void deleteMessage(msg)}
                              className="flex items-center gap-1 rounded px-2 py-1 text-xs font-semibold text-destructive hover:bg-destructive/10"
                            >
                              <Trash2 className="h-3.5 w-3.5" /> {t("Delete")}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
            {typingLine && (
              <p className="mt-2 text-xs text-muted-foreground italic">{typingLine}</p>
            )}
          </>
        )}
      </div>

      <ChatComposer
        autoFocus={focusComposer}
        replyTo={replyTo}
        onCancelReply={() => setReplyTo(null)}
        onSendText={sendText}
        onSendVoice={sendVoice}
        onSendMedia={sendMedia}
        onTyping={onTyping}
      />
    </div>
  );
}
