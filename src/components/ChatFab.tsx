import { useCallback, useEffect, useState } from "react";
import { MessageSquare } from "lucide-react";
import { fetchConversations, totalUnread } from "@/lib/chat";
import { useMe } from "@/lib/erp";
import { CHAT_UNREAD_REFRESH_EVENT, openMessenger } from "@/lib/messenger";
import { useT } from "@/lib/i18n";

/**
 * Floating messages button. Desktop: bottom-right. Mobile: bottom-right
 * above the bottom nav (bottom-20 clears the ~56px nav + safe area).
 * The badge is the unread total EXCLUDING muted conversations — the
 * same totalUnread() the bell uses, so the two counts always agree.
 * It refreshes on mount and whenever Messenger dispatches
 * `chat:unread-refresh` (panel opened/closed, message arrived). A
 * failed fetch leaves the last badge in place — the panel shows the
 * error when opened.
 *
 * Mounted only in the normal authenticated layout, never on /boss
 * (see _authenticated/route.tsx) — the owner opens chat from the
 * button in the boss top bar instead.
 */
export function ChatFab() {
  const { t } = useT();
  const { data: me } = useMe();
  const myId = me?.id ?? "";
  const [unread, setUnread] = useState(0);

  const refresh = useCallback(async () => {
    try {
      const list = await fetchConversations();
      setUnread(totalUnread(list, myId));
    } catch {
      // Badge keeps its last value; the panel surfaces the error.
    }
  }, [myId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const onRefresh = () => void refresh();
    window.addEventListener(CHAT_UNREAD_REFRESH_EVENT, onRefresh);
    return () => window.removeEventListener(CHAT_UNREAD_REFRESH_EVENT, onRefresh);
  }, [refresh]);

  return (
    <button
      type="button"
      onClick={() => openMessenger()}
      aria-label={t("Messages")}
      className="fixed right-4 bottom-20 z-40 flex h-14 w-14 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-lg transition-transform hover:scale-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary md:right-6 md:bottom-6 print:hidden"
    >
      <MessageSquare className="h-6 w-6" />
      {unread > 0 && (
        <span
          aria-label={`${unread} ${t("unread messages")}`}
          className="absolute -top-1 -right-1 flex h-6 min-w-6 items-center justify-center rounded-full bg-destructive px-1.5 text-xs font-bold text-destructive-foreground"
        >
          {unread > 99 ? "99+" : unread}
        </span>
      )}
    </button>
  );
}
