/**
 * Pending "open this chat" request from a push-notification tap.
 *
 * Why a queue: the tap can arrive before anything that can honour it
 * exists. Cold start opens `/?chat=<id>`, and the index route
 * immediately redirects to /dashboard (or /boss for the owner) —
 * dropping the query string before the Messenger panel mounts. A warm
 * tap posts a service-worker message that is lost if the panel (or the
 * whole authenticated layout, e.g. on /auth) is not mounted yet.
 *
 * So the request is captured as early as possible (router creation
 * for the URL, root component for SW messages) into sessionStorage,
 * and the Messenger consumes it when it mounts and its conversation
 * list has loaded. Entries expire after 10 minutes so a stale tap
 * never hijacks a later manual open.
 */

export interface OpenChatRequest {
  conversationId: string;
  /** Reply action: open the chat with the composer focused. */
  reply: boolean;
  /** Epoch ms when the tap was captured. */
  at: number;
}

export const OPEN_CHAT_TTL_MS = 10 * 60 * 1000;
const STORAGE_KEY = "chat:pending-open";

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function defaultStorage(): StorageLike | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

/** Parse `?chat=<id>&reply=1` from a query string. Null when absent. */
export function parseOpenChatSearch(search: string, now = Date.now()): OpenChatRequest | null {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const conversationId = params.get("chat")?.trim();
  if (!conversationId) return null;
  return { conversationId, reply: params.get("reply") === "1", at: now };
}

/** Parse a service-worker `open-chat` postMessage payload. */
export function parseOpenChatMessage(data: unknown, now = Date.now()): OpenChatRequest | null {
  if (!data || typeof data !== "object") return null;
  const msg = data as { type?: unknown; conversationId?: unknown; reply?: unknown };
  if (msg.type !== "open-chat") return null;
  if (typeof msg.conversationId !== "string" || !msg.conversationId.trim()) return null;
  return { conversationId: msg.conversationId, reply: msg.reply === true, at: now };
}

export function isOpenChatFresh(req: OpenChatRequest, now = Date.now()): boolean {
  return now - req.at >= 0 && now - req.at <= OPEN_CHAT_TTL_MS;
}

export function queueOpenChat(
  req: OpenChatRequest,
  storage: StorageLike | null = defaultStorage(),
): void {
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify(req));
  } catch {
    // Storage full/blocked: the in-memory event path still applies.
  }
}

/** Read and clear the queued request; expired entries are dropped. */
export function consumeOpenChat(
  storage: StorageLike | null = defaultStorage(),
  now = Date.now(),
): OpenChatRequest | null {
  let raw: string | null = null;
  try {
    raw = storage?.getItem(STORAGE_KEY) ?? null;
    storage?.removeItem(STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<OpenChatRequest>;
    if (typeof parsed.conversationId !== "string" || !parsed.conversationId) return null;
    const req: OpenChatRequest = {
      conversationId: parsed.conversationId,
      reply: parsed.reply === true,
      at: typeof parsed.at === "number" ? parsed.at : 0,
    };
    return isOpenChatFresh(req, now) ? req : null;
  } catch {
    return null;
  }
}

/**
 * Capture `?chat=` from the current URL into the queue and strip the
 * params so reloads/back-navigation do not reopen the chat. Called
 * before the router is created, i.e. before the index route's
 * redirect can drop the query string. No-op off-browser.
 */
export function captureOpenChatFromUrl(): OpenChatRequest | null {
  if (typeof window === "undefined") return null;
  const req = parseOpenChatSearch(window.location.search);
  if (!req) return null;
  queueOpenChat(req);
  const params = new URLSearchParams(window.location.search);
  params.delete("chat");
  params.delete("reply");
  const query = params.toString();
  window.history.replaceState(
    null,
    "",
    `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`,
  );
  return req;
}
