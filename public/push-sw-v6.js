/* Chat push handler v6 — imported by the generated Workbox service
 * worker (vite.config.ts workbox.importScripts). Bump the file name
 * (push-sw-v7.js, ...) when this file changes so phones pick the new
 * handler up with the next service-worker update.
 *
 * Payloads (JSON):
 *   message (src/lib/push-content.ts buildChatPushPayload):
 *     { title, body, tag, url, conversationId, badgeCount }
 *   incoming audio call (buildCallPushPayload, Phase 2):
 *     { type: "call", title, body, tag, url, callId, conversationId }
 *   nightly report (buildNightlyReportPushPayload, 0086):
 *     { type: "nightly-report", title, body, tag, url, date, branchId }
 *     Tap/"সেভ করুন" opens /nightly-reports?date=...&save=1.
 *
 * Message tap: default/"খুলুন" opens the exact conversation;
 * "রিপ্লাই" opens it with the composer focused. True inline text
 * reply is not supported by Web Push in PWAs (no RemoteInput).
 *
 * Call tap: default/"উত্তর দিন" opens the app to the incoming-call
 * screen (answering still needs the in-app tap — the microphone
 * requires a user gesture in the page). "বাতিল" opens the app, which
 * then declines the call itself: a service worker has no access to
 * the signed-in session, so it cannot call the API directly.
 */
self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    data = { body: event.data ? event.data.text() : "" };
  }
  const isCall = data.type === "call" && data.callId;
  const isReport = data.type === "nightly-report";
  const title = data.title || (isCall ? "অডিও কল" : isReport ? "আজকের রিপোর্ট তৈরি" : "মেসেজ");
  const actions = isCall
    ? [
        { action: "answer", title: "উত্তর দিন" },
        { action: "decline", title: "বাতিল" },
      ]
    : isReport
      ? [
          { action: "save", title: "সেভ করুন" },
          { action: "open", title: "খুলুন" },
        ]
      : [
          { action: "reply", title: "রিপ্লাই" },
          { action: "open", title: "খুলুন" },
        ];
  const maxActions =
    self.Notification && typeof self.Notification.maxActions === "number"
      ? self.Notification.maxActions
      : actions.length;
  const options = {
    body:
      data.body ||
      (isCall
        ? "অডিও কল আসছে…"
        : isReport
          ? "রিপোর্ট তৈরি — ট্যাপ করে সেভ করুন"
          : "নতুন মেসেজ এসেছে"),
    icon: "/icon-192.png",
    badge: "/icon-192.png",
    tag: data.tag || (isCall ? "call-" + data.callId : "chat"),
    renotify: true,
    // Incoming calls must stay on screen until tapped/dismissed —
    // a call alert that auto-expires on mobile data is a missed call.
    requireInteraction: Boolean(isCall),
    // Sound itself is the phone's notification setting; vibration
    // helps the alert get noticed. Calls vibrate longer, like a ring.
    // Never silent.
    silent: false,
    vibrate: isCall ? [500, 200, 500, 200, 500] : [200, 100, 200],
    actions: actions.slice(0, Math.max(0, maxActions)),
    data: {
      url: data.url || "/",
      conversationId: data.conversationId || null,
      callId: isCall ? data.callId : null,
      type: isCall ? "call" : isReport ? "nightly-report" : "message",
    },
  };
  event.waitUntil(
    (async () => {
      await self.registration.showNotification(title, options);
      if (
        !isCall &&
        typeof data.badgeCount === "number" &&
        self.navigator &&
        self.navigator.setAppBadge
      ) {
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
  const isCall = data.type === "call" && data.callId;
  const isReport = data.type === "nightly-report";
  const reply = event.action === "reply";
  const callAction =
    event.action === "answer" ? "answer" : event.action === "decline" ? "decline" : "open";
  // Origin validation (M8): the payload URL is never trusted to
  // leave this origin — a crafted push must not turn a notification
  // tap into an open-redirect to a look-alike site. Anything
  // off-origin (or unparseable) falls back to the app root, keeping
  // only the chat/call params added below.
  let base;
  try {
    base = new URL(data.url || "/", self.location.origin);
    if (base.origin !== self.location.origin) base = new URL("/", self.location.origin);
  } catch (e) {
    base = new URL("/", self.location.origin);
  }
  if (isCall) {
    if (!base.searchParams.get("call")) base.searchParams.set("call", data.callId);
    if (callAction !== "open") base.searchParams.set("callAction", callAction);
  } else {
    if (data.conversationId && !base.searchParams.get("chat")) {
      base.searchParams.set("chat", data.conversationId);
    }
    if (reply) base.searchParams.set("reply", "1");
  }
  const targetUrl = base.href;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of windows) {
        if (new URL(client.url).origin !== self.location.origin) continue;
        // Post first: focus() can reject (or resolve without the page
        // being interactive), and that must never swallow the request.
        // The page queues it (root listener) even if the relevant UI
        // is not mounted yet.
        client.postMessage(
          isCall
            ? { type: "open-call", callId: data.callId, action: callAction }
            : isReport
              ? { type: "open-nightly-report", url: targetUrl }
              : {
                  type: "open-chat",
                  conversationId: data.conversationId || null,
                  reply,
                },
        );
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
