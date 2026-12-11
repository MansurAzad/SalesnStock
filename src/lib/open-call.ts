/**
 * Pending "open this incoming call" request from a push-notification
 * tap — the call twin of src/lib/open-chat.ts, for the same reason:
 * the tap can arrive before anything that can honour it exists. Cold
 * start opens `/?call=<id>` and the index route immediately redirects
 * (dropping the query); a warm tap posts a service-worker message that
 * is lost if the authenticated layout is not mounted yet.
 *
 * So the request is captured as early as possible (router creation
 * for the URL, root component for SW messages) into sessionStorage,
 * and the call provider consumes it once signed in. Entries expire
 * after 2 minutes — a call only rings ~45s, so a stale tap must never
 * resurrect a finished call screen. (The provider still checks the
 * live call row before showing anything.)
 *
 * `action`: "answer" = the উত্তর দিন notification action (open the
 * call screen ready to answer — answering itself still needs the
 * in-app tap, because the microphone needs a user gesture);
 * "decline" = the বাতিল action (open the app, which then declines —
 * a service worker cannot call the API with the user's auth).
 */

export type OpenCallAction = "open" | "answer" | "decline";

export interface OpenCallRequest {
  callId: string;
  action: OpenCallAction;
  /** Epoch ms when the tap was captured. */
  at: number;
}

export const OPEN_CALL_TTL_MS = 2 * 60 * 1000;
const STORAGE_KEY = "chat:pending-call";

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function defaultStorage(): StorageLike | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

function toAction(value: unknown): OpenCallAction {
  return value === "answer" || value === "decline" ? value : "open";
}

/** Parse `?call=<id>&callAction=answer|decline` from a query string. */
export function parseOpenCallSearch(search: string, now = Date.now()): OpenCallRequest | null {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const callId = params.get("call")?.trim();
  if (!callId) return null;
  return { callId, action: toAction(params.get("callAction")), at: now };
}

/** Parse a service-worker `open-call` postMessage payload. */
export function parseOpenCallMessage(data: unknown, now = Date.now()): OpenCallRequest | null {
  if (!data || typeof data !== "object") return null;
  const msg = data as { type?: unknown; callId?: unknown; action?: unknown };
  if (msg.type !== "open-call") return null;
  if (typeof msg.callId !== "string" || !msg.callId.trim()) return null;
  return { callId: msg.callId, action: toAction(msg.action), at: now };
}

export function isOpenCallFresh(req: OpenCallRequest, now = Date.now()): boolean {
  return now - req.at >= 0 && now - req.at <= OPEN_CALL_TTL_MS;
}

export function queueOpenCall(
  req: OpenCallRequest,
  storage: StorageLike | null = defaultStorage(),
): void {
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify(req));
  } catch {
    // Storage full/blocked: the realtime listener still shows the call.
  }
}

/** Read and clear the queued request; expired entries are dropped. */
export function consumeOpenCall(
  storage: StorageLike | null = defaultStorage(),
  now = Date.now(),
): OpenCallRequest | null {
  let raw: string | null = null;
  try {
    raw = storage?.getItem(STORAGE_KEY) ?? null;
    storage?.removeItem(STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<OpenCallRequest>;
    if (typeof parsed.callId !== "string" || !parsed.callId) return null;
    const req: OpenCallRequest = {
      callId: parsed.callId,
      action: toAction(parsed.action),
      at: typeof parsed.at === "number" ? parsed.at : 0,
    };
    return isOpenCallFresh(req, now) ? req : null;
  } catch {
    return null;
  }
}

/**
 * Capture `?call=` from the current URL into the queue and strip the
 * params so reloads/back-navigation do not reopen the call. Called
 * before the router is created, i.e. before the index route's
 * redirect can drop the query string. No-op off-browser.
 */
export function captureOpenCallFromUrl(): OpenCallRequest | null {
  if (typeof window === "undefined") return null;
  const req = parseOpenCallSearch(window.location.search);
  if (!req) return null;
  queueOpenCall(req);
  const params = new URLSearchParams(window.location.search);
  params.delete("call");
  params.delete("callAction");
  const query = params.toString();
  window.history.replaceState(
    null,
    "",
    `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`,
  );
  return req;
}
