import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  fetchConversations,
  fetchUserDirectory,
  setConversationMuted,
  touchPresence,
  type ChatConversation,
  type ChatUser,
} from "@/lib/chat";
import { useChatListSubscription, useChatPresence } from "@/lib/realtime-chat";
import { useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import {
  CHAT_UNREAD_REFRESH_EVENT,
  MESSENGER_OPEN_EVENT,
  dispatchChatUnreadRefresh,
  openMessenger,
} from "@/lib/messenger";
import { consumeOpenChat, isOpenChatFresh, type OpenChatRequest } from "@/lib/open-chat";
import { ChatList } from "./ChatList";
import { ChatView } from "./ChatView";
import { GroupInfo } from "./GroupInfo";
import { NewChatDialog } from "./NewChatDialog";

/**
 * Messenger panel shell. Mounted once in the authenticated layout
 * (normal pages and the owner fullscreen on /boss — see
 * _authenticated/route.tsx) and opened from anywhere with
 * `openMessenger(conversationId?)` from src/lib/messenger.ts.
 *
 * Desktop: right-side slide-over ~400px. Mobile: full-screen overlay.
 * The list owns the conversation refresh; opening a chat loads its
 * messages and marks it read (ChatView). A message arriving for a
 * non-open conversation is picked up by the next list refresh — the
 * list refetches on every open and after every send/delete/leave, and
 * ChatView triggers a refresh when a message arrives while a chat is
 * open, so the badge and previews never go stale. No polling loops.
 *
 * Presence is tracked once here for the whole session (needs the
 * current user id + display name), so other people's headers can show
 * "Online" even while the panel is closed.
 */
export function Messenger() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const myId = me?.id ?? null;
  const myName = me?.full_name ?? me?.email ?? "";

  const [open, setOpen] = useState(false);
  const [conversations, setConversations] = useState<ChatConversation[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showNewChat, setShowNewChat] = useState(false);
  const [showGroupInfo, setShowGroupInfo] = useState(false);
  const [usersById, setUsersById] = useState<Map<string, ChatUser>>(new Map());
  const pendingOpen = useRef<OpenChatRequest | null>(null);
  const [focusComposer, setFocusComposer] = useState(false);
  const conversationsRef = useRef<ChatConversation[]>([]);
  conversationsRef.current = conversations;
  const openRef = useRef(false);
  openRef.current = open;
  const refreshSeqRef = useRef(0);
  const listRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const { onlineUserIds } = useChatPresence(myId, myName);

  // Last-seen heartbeat (v2 feature 2): stamp my presence once when
  // the app opens, then every minute while the Messenger panel is
  // open. A failure is swallowed — presence must never break chat.
  useEffect(() => {
    if (!myId) return;
    void touchPresence().catch(() => {});
  }, [myId]);
  useEffect(() => {
    if (!open || !myId) return;
    const id = setInterval(() => {
      void touchPresence().catch(() => {});
    }, 60_000);
    return () => clearInterval(id);
  }, [open, myId]);

  const refreshConversations = useCallback(async () => {
    // Sequenced (M2/M9): a slow older fetch must not overwrite a
    // newer list (stale unread counts / previews coming back).
    const seq = ++refreshSeqRef.current;
    setListLoading(true);
    try {
      const rows = await fetchConversations();
      if (seq !== refreshSeqRef.current) return;
      setConversations(rows);
      setListError(null);
    } catch (e) {
      if (seq !== refreshSeqRef.current) return;
      setListError(e instanceof Error ? e.message : t("Could not load your chats"));
    } finally {
      if (seq === refreshSeqRef.current) {
        setListLoading(false);
        dispatchChatUnreadRefresh();
      }
    }
  }, [t]);

  // Realtime list/badge refresh (M2): a message arriving, being
  // edited/deleted, or my read/mute state changing on another
  // device updates the list + badges without reopening the panel.
  // Debounced so a burst of messages is one refetch.
  useChatListSubscription(
    myId,
    useCallback(() => {
      if (listRefreshTimerRef.current) clearTimeout(listRefreshTimerRef.current);
      listRefreshTimerRef.current = setTimeout(() => {
        void refreshConversations();
      }, 300);
    }, [refreshConversations]),
  );
  useEffect(
    () => () => {
      if (listRefreshTimerRef.current) clearTimeout(listRefreshTimerRef.current);
    },
    [],
  );

  // Directory for display names (direct-chat titles, sender names).
  // Fetched when the panel opens; cheap enough to re-read each open.
  const refreshDirectory = useCallback(async () => {
    try {
      const rows = await fetchUserDirectory();
      setUsersById(new Map(rows.map((u) => [u.id, u])));
    } catch {
      // Names fall back to "Chat" / "Unknown"; the list still works.
    }
  }, []);

  // Open requests from the FAB, the sidebar entry and the boss button.
  useEffect(() => {
    const onOpen = (e: Event) => {
      const detail = (e as CustomEvent<{ conversationId: string | null; reply?: boolean }>).detail;
      // A queued notification tap (root listener) wins; otherwise use
      // the id carried by the event itself.
      const queued = consumeOpenChat();
      const request: OpenChatRequest | null =
        queued ??
        (detail?.conversationId
          ? {
              conversationId: detail.conversationId,
              reply: detail.reply === true,
              at: Date.now(),
            }
          : null);
      if (request && request.conversationId !== "list") {
        // Warm tap while the panel is ALREADY open (M1): the
        // pending-open effect below only runs when the conversation
        // list changes, so select directly when it is already
        // loaded; otherwise keep it pending AND refetch (the
        // open-triggered refetch does not fire when already open).
        if (conversationsRef.current.some((c) => c.id === request.conversationId)) {
          pendingOpen.current = null;
          setSelectedId(request.conversationId);
          setFocusComposer(request.reply);
          setShowNewChat(false);
          setShowGroupInfo(false);
        } else {
          pendingOpen.current = request;
          if (openRef.current) void refreshConversations();
        }
      }
      setOpen(true);
    };
    window.addEventListener(MESSENGER_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(MESSENGER_OPEN_EVENT, onOpen);
  }, [refreshConversations]);

  // Notification tap cold start: the request was queued before
  // routing (src/router.tsx) or by the root SW listener. Consume it
  // on mount — auth/layout timing no longer matters, because this
  // panel only mounts inside the authenticated layout.
  useEffect(() => {
    const queued = consumeOpenChat();
    if (queued) {
      pendingOpen.current = queued;
      setOpen(true);
    }
  }, []);

  // Every open refetches the list + directory, so a message that
  // arrived while the panel was closed is already there.
  useEffect(() => {
    if (!open) return;
    void refreshConversations();
    void refreshDirectory();
  }, [open, refreshConversations, refreshDirectory]);

  // A requested conversation (e.g. just created from NewChatDialog)
  // is selected once it appears in the fetched list.
  useEffect(() => {
    const pending = pendingOpen.current;
    if (!pending) return;
    // PWA shortcut "মেসেজ" (/?chat=list) only opens the list.
    if (pending.conversationId === "list") {
      pendingOpen.current = null;
      return;
    }
    if (!isOpenChatFresh(pending)) {
      pendingOpen.current = null;
      return;
    }
    if (conversations.some((c) => c.id === pending.conversationId)) {
      setSelectedId(pending.conversationId);
      setFocusComposer(pending.reply);
      pendingOpen.current = null;
    }
    // Not in the list yet: keep pending — the open-triggered refetch
    // (and any later refresh) re-runs this effect when it appears.
  }, [conversations]);

  // Escape closes the panel.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setShowNewChat(false);
        setShowGroupInfo(false);
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  // The FAB badge also listens for this event; refresh it when the
  // panel closes so a just-read chat clears its badge immediately.
  useEffect(() => {
    if (open) return;
    window.dispatchEvent(new CustomEvent(CHAT_UNREAD_REFRESH_EVENT));
  }, [open]);

  const selected = conversations.find((c) => c.id === selectedId) ?? null;

  const openConversation = useCallback((conv: ChatConversation) => {
    pendingOpen.current = null;
    setConversations((current) =>
      current.some((c) => c.id === conv.id) ? current : [conv, ...current],
    );
    setSelectedId(conv.id);
    setOpen(true);
  }, []);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 print:hidden" role="dialog" aria-label={t("Messages")}>
      <div
        className="absolute inset-0 bg-black/50 sm:bg-black/30"
        onClick={() => setOpen(false)}
        aria-hidden
      />
      <div className="absolute inset-0 flex flex-col bg-card text-card-foreground shadow-xl sm:inset-y-0 sm:right-0 sm:left-auto sm:w-[400px] sm:max-w-full sm:border-l">
        {!selected || !myId ? (
          <ChatList
            conversations={conversations}
            myId={myId ?? ""}
            myName={myName}
            myAvatarPath={me?.avatar_url ?? null}
            onPhotoChanged={() => {
              void qc.invalidateQueries({ queryKey: ["me"] });
              void refreshDirectory();
            }}
            usersById={usersById}
            loading={listLoading}
            error={listError}
            onSelect={(conv) => {
              setFocusComposer(false);
              setSelectedId(conv.id);
            }}
            onNewChat={() => setShowNewChat(true)}
            onRetry={() => void refreshConversations()}
            onClose={() => setOpen(false)}
            onToggleMute={(conv) => {
              if (!myId) return;
              const mine = (conv.participants ?? []).find((p) => p.user_id === myId);
              void setConversationMuted(conv.id, !(mine?.muted ?? false))
                .then(() => void refreshConversations())
                .catch(() => {
                  // The list keeps the old mute state; retry from the row.
                });
            }}
          />
        ) : (
          <ChatView
            key={selected.id}
            conversation={selected}
            myId={myId}
            myName={myName}
            isSuperAdmin={!!me && me.roles.includes("super_admin")}
            usersById={usersById}
            onlineUserIds={onlineUserIds}
            focusComposer={focusComposer}
            onBack={() => {
              setSelectedId(null);
              setFocusComposer(false);
            }}
            onOpenGroupInfo={() => setShowGroupInfo(true)}
            onConversationChanged={() => void refreshConversations()}
            onClose={() => setOpen(false)}
          />
        )}

        <NewChatDialog
          open={showNewChat}
          onOpenChange={setShowNewChat}
          myId={myId ?? ""}
          onOpenConversation={openConversation}
        />
        {selected && selected.kind === "group" && myId && (
          <GroupInfo
            open={showGroupInfo}
            onOpenChange={setShowGroupInfo}
            conversation={selected}
            usersById={usersById}
            myId={myId}
            onChanged={() => void refreshConversations()}
            onLeft={() => {
              setSelectedId(null);
              void refreshConversations();
            }}
          />
        )}
      </div>
    </div>
  );
}

// Re-exported so callers that already import from the panel module can
// open it without importing src/lib/messenger directly.
export { openMessenger };
