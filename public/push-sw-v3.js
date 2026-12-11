/* Chat push handler v3 — imported by the generated Workbox service
 * worker (vite.config.ts workbox.importScripts). Bump the file name
 * (push-sw-v4.js, ...) when this file changes so phones pick the new
 * handler up with the next service-worker update.
 *
 * Payload (JSON, built by src/lib/push-content.ts):
 * { title, body, tag, url, conversationId, badgeCount }
 *
 * Tap behaviour: default tap and the "খুলুন" (Open) action open the
 * exact conversation; the "রিপ্লাই" (Reply) action opens it with the
 * composer focused. True inline text reply is not supported by Web
 * Push in PWAs (no RemoteInput), so Reply is the closest affordance.
 */
self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    data = { body: event.data ? event.data.text() : "" };
  }
  const title = data.title || "মেসেজ";
  const actions = [
    { action: "reply", title: "রিপ্লাই" },
    { action: "open", title: "খুলুন" },
  ];
  const maxActions =
    self.Notification && typeof self.Notification.maxActions === "number"
      ? self.Notification.maxActions
      : actions.length;
  const options = {
    body: data.body || "নতুন মেসেজ এসেছে",
    icon: "/icon-192.png",
    badge: "/icon-192.png",
    tag: data.tag || "chat",
    renotify: true,
    // Sound itself is the phone's notification setting; vibration
    // helps the alert get noticed. Never silent.
    silent: false,
    vibrate: [200, 100, 200],
    actions: actions.slice(0, Math.max(0, maxActions)),
    data: {
      url: data.url || "/",
      conversationId: data.conversationId || null,
    },
  };
  event.waitUntil(
    (async () => {
      await self.registration.showNotification(title, options);
      if (typeof data.badgeCount === "number" && self.navigator && self.navigator.setAppBadge) {
        try {
          if (data.badgeCount > 0) await self.navigator.setAppBadge(data.badgeCount);
          else if (self.navigator.clearAppBadge) await self.navigator.clearAppBadge();
        } catch (e) {
          /* badge is decoration */
        }
      }
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const reply = event.action === "reply";
  const base = new URL(data.url || "/", self.location.origin);
  if (data.conversationId && !base.searchParams.get("chat")) {
    base.searchParams.set("chat", data.conversationId);
  }
  if (reply) base.searchParams.set("reply", "1");
  const targetUrl = base.href;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of windows) {
        if (new URL(client.url).origin !== self.location.origin) continue;
        // Post first: focus() can reject (or resolve without the page
        // being interactive), and that must never swallow the
        // open-chat request. The page queues it (root listener) even
        // if Messenger is not mounted yet.
        client.postMessage({
          type: "open-chat",
          conversationId: data.conversationId || null,
          reply,
        });
        try {
          await client.focus();
        } catch (e) {
          /* window may already be focused; message already posted */
        }
        return;
      }
      await self.clients.openWindow(targetUrl);
    })(),
  );
});

/* Browsers occasionally rotate a subscription. Re-subscribe with the
 * same application server key; the app re-saves the row on next load
 * (ensurePushSubscription), and the server prunes the dead endpoint. */
self.addEventListener("pushsubscriptionchange", (event) => {
  const key =
    event.oldSubscription && event.oldSubscription.options
      ? event.oldSubscription.options.applicationServerKey
      : null;
  if (!key) return;
  event.waitUntil(
    self.registration.pushManager
      .subscribe({ userVisibleOnly: true, applicationServerKey: key })
      .catch(() => undefined),
  );
});
