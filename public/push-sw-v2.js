/* Chat push handler — imported by the generated Workbox service
 * worker (vite.config.ts workbox.importScripts). Bump the file name
 * (push-sw-v2.js, ...) when this file changes so phones pick the new
 * handler up with the next service-worker update.
 *
 * Payload (JSON, built by src/lib/push-content.ts):
 * { title, body, tag, url, conversationId, badgeCount }
 */
self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    data = { body: event.data ? event.data.text() : "" };
  }
  const title = data.title || "মেসেজ";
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
  const targetUrl = new URL(data.url || "/", self.location.origin).href;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of windows) {
        if (new URL(client.url).origin === self.location.origin) {
          await client.focus();
          client.postMessage({
            type: "open-chat",
            conversationId: data.conversationId || null,
          });
          return;
        }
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
