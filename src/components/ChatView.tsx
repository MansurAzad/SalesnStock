import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  CheckCheck,
  ChevronLeft,
  Info,
  MoreHorizontal,
  Reply,
  Trash2,
  X,
} from "lucide-react";
import {
  deleteMessageForEveryone,
  fetchMessages,
  formatChatTime,
  markConversationRead,
  sendTextMessage,
  sendVoiceMessage,
  type ChatConversation,
  type ChatMessage,
  type ChatUser,
} from "@/lib/chat";
import { useChatMessageSubscription, useTypingBroadcast } from "@/lib/realtime-chat";
import { useT } from "@/lib/i18n";
import { ChatComposer, type ReplyTarget } from "./ChatComposer";
import { VoiceBubble } from "./VoiceBubble";
import { avatarColorFor, chatTitle, initialsFor } from "./ChatList";

const PAGE_SIZE = 50;

/**
 * One open conversation: message history, realtime appends, typing
 * indicator, reply + delete-for-everyone, voice playback, delivery
 * ticks.
 *
 * Ticks (v1, honest): a single tick means the message was sent. A
 * double blue tick means at least one other participant's last_read_at
 * has passed the message time — i.e. they opened the chat after it
 * was sent. There is no separate "delivered" state: the realtime
 * subscription echo is not delivery proof, so it is not shown as one.
 * Last seen is not tracked server-side in v1, so the header shows
 * "Online" when presence says so and nothing otherwise — never an
 * invented time.
 */
export function ChatView({
  conversation,
  myId,
  myName,
  usersById,
  onlineUserIds,
  onBack,
  onOpenGroupInfo,
  onConversationChanged,
  onClose,
}: {
  conversation: ChatConversation;
  myId: string;
  myName: string;
  usersById: Map<string, ChatUser>;
  onlineUserIds: Set<string>;
  onBack: () => void;
  onOpenGroupInfo: () => void;
  onConversationChanged: () => void;
  onClose?: () => void;
}) {
  const { t, lang } = useT();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [replyTo, setReplyTo] = useState<ReplyTarget | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const nearBottomRef = useRef(true);
  const lastTypingRef = useRef(0);

  const title = chatTitle(conversation, myId, usersById, t("Chat"));
  const isGroup = conversation.kind === "group";
  const otherId = isGroup
    ? null
    : ((conversation.participants ?? []).find((p) => p.user_id !== myId)?.user_id ?? null);
  const otherOnline = otherId !== null && onlineUserIds.has(otherId);

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  const markRead = useCallback(() => {
    void markConversationRead(conversation.id).catch(() => {
      // Badge clears on the next list refresh anyway.
    });
  }, [conversation.id]);

  // Open: load the page, mark read, clear the badge.
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setReplyTo(null);
    setMenuFor(null);
    setHasMore(false);
    void fetchMessages(conversation.id, { limit: PAGE_SIZE })
      .then((rows) => {
        if (cancelled) return;
        setMessages(rows);
        setHasMore(rows.length === PAGE_SIZE);
        setLoading(false);
        requestAnimationFrame(scrollToBottom);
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

  const appendMessage = useCallback(
    (msg: ChatMessage) => {
      setMessages((current) => {
        if (current.some((m) => m.id === msg.id)) return current;
        return [...current, msg];
      });
      if (msg.sender_id !== myId) {
        markRead();
        onConversationChanged();
      }
      if (nearBottomRef.current || msg.sender_id === myId) {
        requestAnimationFrame(scrollToBottom);
      }
    },
    [myId, markRead, onConversationChanged, scrollToBottom],
  );

  useChatMessageSubscription(conversation.id, appendMessage);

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
        limit: PAGE_SIZE,
      });
      setHasMore(older.length === PAGE_SIZE);
      setMessages((current) => [...older, ...current]);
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

  const deleteMessage = async (msg: ChatMessage) => {
    setMenuFor(null);
    if (!window.confirm(t("Delete this message for everyone?"))) return;
    try {
      await deleteMessageForEveryone(msg.id);
      setMessages((current) =>
        current.map((m) =>
          m.id === msg.id
            ? { ...m, deleted_at: new Date().toISOString(), body: "", voice_url: null }
            : m,
        ),
      );
      onConversationChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : t("Could not delete the message"));
    }
  };

  const replyPreviewFor = (msg: ChatMessage): string => {
    if (msg.deleted_at) return t("This message was deleted");
    if (msg.kind === "voice") return t("Voice message");
    const text = msg.body.trim();
    return text.length > 60 ? `${text.slice(0, 60).trimEnd()}…` : text;
  };

  const isRead = (msg: ChatMessage): boolean =>
    (conversation.participants ?? []).some(
      (p) => p.user_id !== myId && p.last_read_at !== null && p.last_read_at >= msg.created_at,
    );

  const typingLine =
    typingNames.length === 1
      ? `${typingNames[0]} ${t("is typing…")}`
      : typingNames.length > 1
        ? `${typingNames.join(", ")} ${t("are typing…")}`
        : null;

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
        <span
          aria-hidden
          className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-sm font-bold text-white ${avatarColorFor(title)}`}
        >
          {initialsFor(title)}
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold">{title}</div>
          <div className="truncate text-xs text-muted-foreground">
            {isGroup
              ? `${(conversation.participants ?? []).length} ${t("members")}`
              : otherOnline
                ? t("Online")
                : ""}
          </div>
        </div>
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
                    setHasMore(rows.length === PAGE_SIZE);
                    setLoading(false);
                    requestAnimationFrame(scrollToBottom);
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
                const mine = msg.sender_id === myId;
                const senderName =
                  usersById.get(msg.sender_id)?.name ?? (mine ? myName : t("Unknown"));
                const replied = msg.reply_to
                  ? messages.find((m) => m.id === msg.reply_to)
                  : undefined;
                return (
                  <li key={msg.id} className={`flex ${mine ? "justify-end" : "justify-start"}`}>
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
                        ) : msg.kind === "voice" ? (
                          <VoiceBubble message={msg} />
                        ) : (
                          <p className="whitespace-pre-wrap">{msg.body}</p>
                        )}
                        <div
                          className={`mt-1 flex items-center justify-end gap-1 text-[11px] ${
                            mine ? "text-primary-foreground/70" : "text-muted-foreground"
                          }`}
                        >
                          <span>{formatChatTime(msg.created_at, lang)}</span>
                          {mine && !msg.deleted_at && (
                            <span aria-label={isRead(msg) ? t("Read") : t("Sent")}>
                              {isRead(msg) ? (
                                <CheckCheck className="h-3.5 w-3.5 text-sky-400" />
                              ) : (
                                <Check className="h-3.5 w-3.5" />
                              )}
                            </span>
                          )}
                        </div>
                        {!msg.deleted_at && (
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
                      {menuFor === msg.id && !msg.deleted_at && (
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
        replyTo={replyTo}
        onCancelReply={() => setReplyTo(null)}
        onSendText={sendText}
        onSendVoice={sendVoice}
        onTyping={onTyping}
      />
    </div>
  );
}
