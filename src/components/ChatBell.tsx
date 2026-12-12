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
  const refreshSeqRef = useRef(0);

  const refresh = useCallback(async () => {
    // M9: skip while myId is still "" (totalUnread would count
    // everything) and sequence fetches latest-wins.
    if (!myId) return;
    const seq = ++refreshSeqRef.current;
    try {
      const rows = await fetchConversations();
      if (mountedRef.current && seq === refreshSeqRef.current) setConversations(rows);
    } catch {
      // Bell keeps its last count; the panel surfaces the error.
    }
  }, [myId]);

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
          {/* Mobile: full-width sheet under the header so Bangla
              previews wrap readably instead of squeezing into a
              320px dropdown. Desktop: anchored dropdown. */}
          <span className="fixed inset-x-3 top-16 z-50 flex max-h-[75dvh] flex-col overflow-hidden rounded-xl border bg-card text-card-foreground shadow-lg sm:absolute sm:inset-x-auto sm:top-11 sm:right-0 sm:max-h-none sm:w-96">
            <span className="block shrink-0 border-b px-4 py-3 text-base font-semibold">
              {t("Notifications")}
            </span>
            {unreadList.length === 0 ? (
              <span className="block px-4 py-8 text-center text-sm text-muted-foreground">
                {t("No unread messages")}
              </span>
            ) : (
              <ul className="min-h-0 flex-1 overflow-y-auto overscroll-contain sm:max-h-96">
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
                        className="flex min-h-16 w-full items-start gap-3 px-4 py-3.5 text-left hover:bg-accent/50 active:bg-accent/60"
                      >
                        <ChatAvatar
                          conversation={conv}
                          myId={myId}
                          usersById={usersById}
                          className="mt-0.5 h-11 w-11 shrink-0"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                            <span className="min-w-0 text-[15px] leading-snug font-semibold break-words">
                              {title}
                            </span>
                            <span className="text-xs whitespace-nowrap text-muted-foreground">
                              {formatChatTime(conv.last_message_at ?? conv.created_at, lang)}
                            </span>
                          </span>
                          <span className="mt-1 flex items-start gap-2">
                            <span className="line-clamp-3 min-w-0 flex-1 text-sm leading-relaxed font-medium break-words whitespace-normal text-foreground">
                              {last ? listPreview(last, t) : ""}
                            </span>
                            <span className="mt-0.5 flex h-6 min-w-6 shrink-0 items-center justify-center rounded-full bg-primary px-1.5 text-xs font-bold text-primary-foreground">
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
