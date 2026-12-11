import { useEffect, useState } from "react";
import { Plus, Users, Volume2, VolumeX, X } from "lucide-react";
import {
  CHAT_MEDIA_BUCKET,
  formatChatTime,
  getSignedChatUrl,
  listPreview,
  type ChatConversation,
  type ChatUser,
} from "@/lib/chat";
import { useT } from "@/lib/i18n";
import { ChatPushBanner } from "./ChatPushBanner";

/** Display title: group title, or the other person's name for a direct chat. */
export function chatTitle(
  conv: ChatConversation,
  myId: string,
  usersById: Map<string, ChatUser>,
  fallback: string,
): string {
  if (conv.kind === "group") return conv.title ?? fallback;
  const other = (conv.participants ?? []).find((p) => p.user_id !== myId);
  return (other && usersById.get(other.user_id)?.name) ?? fallback;
}

/** Initials for the avatar circle: first letters of the first two words. */
export function initialsFor(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  return parts
    .slice(0, 2)
    .map((p) => p[0])
    .join("")
    .toUpperCase();
}

/** A stable avatar colour picked from the name, so chats are recognisable. */
const AVATAR_COLORS = [
  "bg-emerald-600",
  "bg-sky-600",
  "bg-amber-600",
  "bg-rose-600",
  "bg-violet-600",
  "bg-teal-600",
  "bg-orange-600",
  "bg-indigo-600",
];

export function avatarColorFor(name: string): string {
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length] ?? AVATAR_COLORS[0]!;
}

/**
 * Chat avatar (v2 feature 7): a group photo when the group has one
 * (signed URL from the private chat-media bucket, fetched on demand),
 * otherwise the initials+colour circle — Users icon for groups,
 * initials for direct chats. Direct chats never have a photo in v1.
 */
export function ChatAvatar({
  conversation,
  myId,
  usersById,
  className,
}: {
  conversation: ChatConversation;
  myId: string;
  usersById: Map<string, ChatUser>;
  className: string;
}) {
  const { t } = useT();
  const [url, setUrl] = useState<string | null>(null);
  const isGroup = conversation.kind === "group";
  const title = chatTitle(conversation, myId, usersById, t("Chat"));

  useEffect(() => {
    if (!isGroup || !conversation.avatar_url) return;
    let cancelled = false;
    void getSignedChatUrl(CHAT_MEDIA_BUCKET, conversation.avatar_url)
      .then((signed) => {
        if (!cancelled) setUrl(signed);
      })
      .catch(() => {
        // Fall back to the initials circle; the photo is optional.
      });
    return () => {
      cancelled = true;
    };
  }, [isGroup, conversation.avatar_url]);

  if (isGroup && url) {
    return (
      <img src={url} alt={title} className={`${className} shrink-0 rounded-full object-cover`} />
    );
  }
  return (
    <span
      aria-hidden
      className={`flex shrink-0 items-center justify-center rounded-full text-sm font-bold text-white ${avatarColorFor(title)} ${className}`}
    >
      {isGroup ? <Users className="h-5 w-5" /> : initialsFor(title)}
    </span>
  );
}

export function ChatList({
  conversations,
  myId,
  usersById,
  loading,
  error,
  onSelect,
  onNewChat,
  onRetry,
  onClose,
  onToggleMute,
}: {
  conversations: ChatConversation[];
  myId: string;
  usersById: Map<string, ChatUser>;
  loading: boolean;
  error: string | null;
  onSelect: (conv: ChatConversation) => void;
  onNewChat: () => void;
  onRetry: () => void;
  onClose?: () => void;
  onToggleMute?: (conv: ChatConversation) => void;
}) {
  const { t, lang } = useT();

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b px-4 py-3">
        <h2 className="min-w-0 flex-1 truncate text-lg font-semibold">{t("Messages")}</h2>
        <button
          type="button"
          onClick={onNewChat}
          aria-label={t("New chat")}
          className="flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-sm font-semibold text-primary-foreground hover:opacity-90"
        >
          <Plus className="h-4 w-4" /> {t("New chat")}
        </button>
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

      <ChatPushBanner />

      {loading ? (
        <p className="py-16 text-center text-sm text-muted-foreground">{t("Loading…")}</p>
      ) : error ? (
        <div className="px-4 py-8 text-center">
          <p className="text-sm font-semibold">{error}</p>
          <button
            type="button"
            onClick={onRetry}
            className="mt-3 rounded-md border px-3 py-1.5 text-sm font-semibold hover:bg-accent"
          >
            {t("Try again")}
          </button>
        </div>
      ) : conversations.length === 0 ? (
        <div className="px-4 py-16 text-center">
          <p className="text-sm font-semibold">{t("No chats yet")}</p>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("Start a chat to message your team.")}
          </p>
          <button
            type="button"
            onClick={onNewChat}
            className="mt-4 rounded-md bg-primary px-3 py-1.5 text-sm font-semibold text-primary-foreground hover:opacity-90"
          >
            {t("New chat")}
          </button>
        </div>
      ) : (
        <ul className="min-h-0 flex-1 overflow-y-auto">
          {conversations.map((conv) => {
            const title = chatTitle(conv, myId, usersById, t("Chat"));
            const myParticipant = (conv.participants ?? []).find((p) => p.user_id === myId);
            const last = conv.lastMessage;
            const preview = !last ? "" : listPreview(last, t);
            const timeSource = conv.last_message_at ?? conv.created_at;
            const unread = conv.unreadCount ?? 0;
            const muted = myParticipant?.muted ?? false;
            return (
              <li key={conv.id}>
                <div className="flex items-center border-b">
                  <button
                    type="button"
                    onClick={() => onSelect(conv)}
                    aria-label={`${title}${unread > 0 ? `, ${unread} ${t("unread messages")}` : ""}`}
                    className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3 text-left hover:bg-accent/50"
                  >
                    <ChatAvatar
                      conversation={conv}
                      myId={myId}
                      usersById={usersById}
                      className="h-11 w-11"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline gap-2">
                        <span className="min-w-0 flex-1 truncate text-sm font-semibold">
                          {title}
                        </span>
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {formatChatTime(timeSource, lang)}
                        </span>
                      </span>
                      <span className="mt-0.5 flex items-center gap-1.5">
                        <span
                          className={`min-w-0 flex-1 truncate text-sm ${
                            unread > 0 ? "font-semibold text-foreground" : "text-muted-foreground"
                          }`}
                        >
                          {preview}
                        </span>
                        {unread > 0 && (
                          <span className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-primary px-1.5 text-[11px] font-bold text-primary-foreground">
                            {unread > 99 ? "99+" : unread}
                          </span>
                        )}
                      </span>
                    </span>
                  </button>
                  {onToggleMute && (
                    <button
                      type="button"
                      onClick={() => onToggleMute(conv)}
                      aria-label={muted ? t("Unmute conversation") : t("Mute conversation")}
                      aria-pressed={muted}
                      title={muted ? t("Unmute conversation") : t("Mute conversation")}
                      className={`mr-2 shrink-0 rounded-md p-2 hover:bg-accent ${
                        muted ? "text-muted-foreground" : "text-muted-foreground/50"
                      }`}
                    >
                      {muted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
