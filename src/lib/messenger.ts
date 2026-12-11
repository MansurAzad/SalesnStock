/**
 * Messenger open state — shared by the FAB, the sidebar menu entry and
 * the owner-dashboard button.
 *
 * The Messenger panel mounts once inside the authenticated layout and
 * listens for the `messenger:open` window event; anything that wants
 * the panel open just calls `openMessenger()` (optionally with a
 * conversation id to jump straight into that chat). A CustomEvent
 * keeps the callers decoupled from the panel — no context provider
 * has to wrap the whole app, and the boss page (which renders no app
 * chrome) can open the same panel with the same call.
 *
 * `chat:unread-refresh` is dispatched by Messenger after every
 * conversation refetch so the FAB badge can re-read the unread total
 * without a polling loop.
 */

export const MESSENGER_OPEN_EVENT = "messenger:open";
export const CHAT_UNREAD_REFRESH_EVENT = "chat:unread-refresh";

export function openMessenger(conversationId?: string, options?: { reply?: boolean }): void {
  window.dispatchEvent(
    new CustomEvent<{ conversationId: string | null; reply: boolean }>(MESSENGER_OPEN_EVENT, {
      detail: { conversationId: conversationId ?? null, reply: options?.reply === true },
    }),
  );
}

export function dispatchChatUnreadRefresh(): void {
  window.dispatchEvent(new CustomEvent(CHAT_UNREAD_REFRESH_EVENT));
}
