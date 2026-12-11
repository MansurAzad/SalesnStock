// The only place the offline app-shell service worker (/sw.js) is registered.
// Never registers in dev, iframes or Lovable preview hosts; ?sw=off removes it.
function refused(): boolean {
  if (!import.meta.env.PROD) return true;
  if (window.self !== window.top) return true;
  const h = window.location.hostname.toLowerCase();
  const first = h.split(".")[0] ?? "";
  const lovableish =
    h.endsWith(".lovable.app") || h.endsWith(".gpt-eng.com") || h.endsWith(".gptengineer.run");
  if (lovableish && /^(?:id-preview|preview)(?:-[a-z0-9]+)?--.+$/.test(first)) return true;
  if (lovableish && /^project--[^.]+-dev$/.test(first)) return true;
  if (h === "lovableproject.com" || h.endsWith(".lovableproject.com")) return true;
  if (h === "lovableproject-dev.com" || h.endsWith(".lovableproject-dev.com")) return true;
  if (h === "beta.lovable.dev" || h.endsWith(".beta.lovable.dev")) return true;
  if (new URLSearchParams(window.location.search).get("sw") === "off") return true;
  return false;
}

export async function registerOfflineShell() {
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;
  if (refused()) {
    const regs = await navigator.serviceWorker.getRegistrations();
    await Promise.all(
      regs.filter((r) => r.active?.scriptURL.endsWith("/sw.js")).map((r) => r.unregister()),
    );
    return;
  }
  try {
    const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    // Phones can sit on an old SW for days (installed PWA, rarely
    // fully closed) — an old SW has no push handler, so notifications
    // silently never arrive. Ask for an update on every load; the
    // generated SW uses skipWaiting/clientsClaim, so the new handler
    // takes over without waiting for all tabs to close.
    void registration.update().catch(() => undefined);
  } catch (e) {
    console.warn("Offline shell not available", e);
  }
}
