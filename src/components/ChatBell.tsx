import { useCallback, useEffect, useRef, useState } from "react";
import { Bell } from "lucide-react";
import {
  fetchConversations,
  fetchUserDirectory,
  formatChatTime,
  listPreview,
  totalUnread,
  type ChatConversation,
  type ChatUser,
} from "@/lib/chat";
import { useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { CHAT_UNREAD_REFRESH_EVENT, openMessenger } from "@/lib/messenger";
import { ChatAvatar, chatTitle } from "./ChatList";

/**
 * Notification bell (v2 feature 3, in-app only — no web push).
 * Sits in the authenticated layout top bar. The badge is the unread
 * total EXCLUDING muted conversations — the same totalUnread() the
 * FAB badge uses, so the two counts always agree. The dropdown lists
 * unread conversations newest first (title + preview + time); tapping
 * one opens that chat, which marks it read (existing ChatView
 * behaviour). Muted conversations never appear in the count or the
 * list.
 */
export function ChatBell() {
  const { t, lang } = useT();
  const { data: me } = useMe();
  const myId = me?.id ?? "";
  const [conversations, setConversations] = useState<ChatConversation[]>([]);
  const [usersById, setUsersById] = useState<Map<string, ChatUser>>(new Map());
  const [open, setOpen] = useState(false);
  const mountedRef = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const rows = await fetchConversations();
      if (mountedRef.current) setConversations(rows);
    } catch {
      // Bell keeps its last count; the panel surfaces the error.
    }
  }, []);

  const refreshDirectory = useCallback(async () => {
    try {
      const rows = await fetchUserDirectory();
      if (mountedRef.current) setUsersById(new Map(rows.map((u) => [u.id, u])));
    } catch {
      // Titles fall back to "Chat"; the list still works.
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void refresh();
    void refreshDirectory();
    return () => {
      mountedRef.current = false;
    };
  }, [refresh, refreshDirectory]);

  useEffect(() => {
    const onRefresh = () => void refresh();
    window.addEventListener(CHAT_UNREAD_REFRESH_EVENT, onRefresh);
    return () => window.removeEventListener(CHAT_UNREAD_REFRESH_EVENT, onRefresh);
  }, [refresh]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const unreadList = conversations.filter((c) => {
    const mine = (c.participants ?? []).find((p) => p.user_id === myId);
    return (c.unreadCount ?? 0) > 0 && !mine?.muted;
  });
  const total = totalUnread(conversations, myId);

  return (
    <span className="relative shrink-0 print:hidden">
      <button
        type="button"
        onClick={() => {
          setOpen((o) => !o);
          void refresh();
        }}
        aria-label={t("Notifications")}
        aria-expanded={open}
        className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <Bell className="h-5 w-5" />
        {total > 0 && (
          <span
            aria-label={`${total} ${t("unread messages")}`}
            className="absolute top-0 right-0 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-destructive px-1 text-[10px] leading-none font-bold text-destructive-foreground ring-2 ring-background"
          >
            {total > 99 ? "99+" : total}
          </span>
        )}
      </button>
      {open && (
        <>
          <span className="fixed inset-0 z-40" onClick={() => setOpen(false)} aria-hidden />
          <span className="absolute top-11 right-0 z-50 w-80 max-w-[90vw] overflow-hidden rounded-lg border bg-card shadow-lg">
            <span className="block border-b px-4 py-2 text-sm font-semibold">
              {t("Notifications")}
            </span>
            {unreadList.length === 0 ? (
              <span className="block px-4 py-8 text-center text-sm text-muted-foreground">
                {t("No unread messages")}
              </span>
            ) : (
              <ul className="max-h-96 overflow-y-auto">
                {unreadList.map((conv) => {
                  const title = chatTitle(conv, myId, usersById, t("Chat"));
                  const last = conv.lastMessage;
                  return (
                    <li key={conv.id} className="border-b last:border-b-0">
                      <button
                        type="button"
                        onClick={() => {
                          setOpen(false);
                          openMessenger(conv.id);
                        }}
                        className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-accent/50"
                      >
                        <ChatAvatar
                          conversation={conv}
                          myId={myId}
                          usersById={usersById}
                          className="h-10 w-10"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-baseline gap-2">
                            <span className="min-w-0 flex-1 truncate text-sm font-semibold">
                              {title}
                            </span>
                            <span className="shrink-0 text-xs text-muted-foreground">
                              {formatChatTime(conv.last_message_at ?? conv.created_at, lang)}
                            </span>
                          </span>
                          <span className="mt-0.5 flex items-center gap-1.5">
                            <span className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">
                              {last ? listPreview(last, t) : ""}
                            </span>
                            <span className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-primary px-1.5 text-[11px] font-bold text-primary-foreground">
                              {(conv.unreadCount ?? 0) > 99 ? "99+" : conv.unreadCount}
                            </span>
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </span>
        </>
      )}
    </span>
  );
}
