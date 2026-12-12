import { useCallback, useEffect, useRef, useState } from "react";
import { MessageSquare } from "lucide-react";
import { fetchConversations, totalUnread } from "@/lib/chat";
import { useMe } from "@/lib/erp";
import { CHAT_UNREAD_REFRESH_EVENT, openMessenger } from "@/lib/messenger";
import { ensurePushSubscription, syncAppBadge } from "@/lib/push";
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
  const refreshSeqRef = useRef(0);

  const refresh = useCallback(async () => {
    // M9: before `me` loads myId is "" and totalUnread would count
    // every conversation (no participant row matches, so none is
    // muted) — skip until the account is known. Sequenced so a
    // slow older fetch cannot resurrect a cleared badge.
    if (!myId) return;
    const seq = ++refreshSeqRef.current;
    try {
      const list = await fetchConversations();
      if (seq !== refreshSeqRef.current) return;
      const count = totalUnread(list, myId);
      setUnread(count);
      // App-icon badge follows the same count (muted excluded).
      void syncAppBadge(count);
    } catch {
      // Badge keeps its last value; the panel surfaces the error.
    }
  }, [myId]);

  useEffect(() => {
    void refresh();
    // If notification permission was already granted, keep this
    // device's push subscription stored (never prompts here).
    void ensurePushSubscription();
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
      className="fixed right-4 bottom-20 z-40 flex h-11 w-11 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-lg transition-transform hover:scale-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary md:right-6 md:bottom-6 md:h-14 md:w-14 print:hidden"
    >
      <MessageSquare className="h-5 w-5 md:h-6 md:w-6" />
      {unread > 0 && (
        <span
          aria-label={`${unread} ${t("unread messages")}`}
          className="absolute -top-1 right-0 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-destructive px-1 text-[10px] leading-none font-bold text-destructive-foreground ring-2 ring-background md:h-6 md:min-w-6 md:px-1.5 md:text-xs"
        >
          {unread > 99 ? "99+" : unread}
        </span>
      )}
    </button>
  );
}
