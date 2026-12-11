// Stale-chunk recovery.
//
// The app ships many times a day and every route is its own hashed JS
// chunk. A tab (or the PWA) left open across a deploy still holds the OLD
// chunk map: the first navigation to a page whose chunk was not loaded
// yet asks the server for a file the new deploy deleted, the dynamic
// import rejects, and the root error boundary shows "This page didn't
// load". The service worker makes this more likely, not less: the
// generated SW uses skipWaiting + clientsClaim + cleanupOutdatedCaches,
// so a new deploy takes over open tabs and drops the old precache while
// the old JS is still running.
//
// The only real cure is loading the fresh HTML/chunks, i.e. a full page
// reload. Do it automatically, but at most once per cooldown window per
// tab (sessionStorage), so a genuinely broken deploy or a dead network
// cannot loop the reload forever — after one failed attempt the normal
// error screen (with its manual buttons) is what the user sees.

const RELOAD_GUARD_KEY = "erp-chunk-reload-at";
export const CHUNK_RELOAD_COOLDOWN_MS = 60_000;

const CHUNK_ERROR_PATTERNS = [
  "failed to fetch dynamically imported module",
  "error loading dynamically imported module",
  "importing a module script failed",
  "loading chunk",
  "chunkloaderror",
  "unable to preload css",
];

export function isChunkLoadError(error: unknown): boolean {
  if (!error) return false;
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const haystack = `${name} ${message}`.toLowerCase();
  return CHUNK_ERROR_PATTERNS.some((p) => haystack.includes(p));
}

export interface ReloadGuardStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * True (and records the attempt) when an automatic reload is allowed:
 * no reload was attempted within the cooldown window. Storage failures
 * (private mode, quota) fail closed — no auto-reload, manual screen.
 */
export function claimChunkReload(
  storage: ReloadGuardStorage,
  now: number = Date.now(),
  cooldownMs: number = CHUNK_RELOAD_COOLDOWN_MS,
): boolean {
  try {
    const last = Number(storage.getItem(RELOAD_GUARD_KEY));
    if (Number.isFinite(last) && last > 0 && now - last < cooldownMs) return false;
    storage.setItem(RELOAD_GUARD_KEY, String(now));
    return true;
  } catch {
    return false;
  }
}

/** Reload the page once if `error` is a stale-chunk failure. */
export function reloadOnceForChunkError(error: unknown): boolean {
  if (typeof window === "undefined") return false;
  if (!isChunkLoadError(error)) return false;
  if (!claimChunkReload(window.sessionStorage)) return false;
  window.location.reload();
  return true;
}

/**
 * Vite fires `vite:preloadError` when a lazily imported chunk (or its
 * CSS) cannot be loaded — the same stale-deploy failure, caught before
 * it reaches a route error boundary. preventDefault stops Vite from
 * rethrowing; the guarded reload fetches the fresh build.
 */
export function installChunkErrorReload(): () => void {
  if (typeof window === "undefined") return () => {};
  const onPreloadError = (event: Event) => {
    event.preventDefault();
    if (claimChunkReload(window.sessionStorage)) window.location.reload();
  };
  window.addEventListener("vite:preloadError", onPreloadError);
  return () => window.removeEventListener("vite:preloadError", onPreloadError);
}
