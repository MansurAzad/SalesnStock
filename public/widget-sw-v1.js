/* Windows 11 Widgets Board handler v1 — imported by the generated
 * Workbox service worker (vite.config.ts workbox.importScripts).
 * Bump the file name (widget-sw-v2.js, ...) when this file changes.
 *
 * Widget "firoza-today" (public/manifest.webmanifest "widgets"):
 * today's sales + partner dues + overdue kisti as an Adaptive Card.
 *
 * Data honesty: there is NO server endpoint and no credential here.
 * The signed-in app page posts the totals it already shows the user
 * (src/lib/widget-data.ts) to this worker, which caches them on the
 * device and re-renders the widget. Before the app is opened once,
 * the placeholder data file is shown. Anyone who can see the PC's
 * Widgets Board can see these totals — that is inherent to widgets.
 *
 * Every handler no-ops where self.widgets is unsupported (Android,
 * iOS, macOS, non-Edge browsers), so this file is safe everywhere.
 */
(function () {
  var TAG = "firoza-today";
  var CACHE_NAME = "erp-widget-data";
  var DATA_KEY = "/__widget-data/firoza-today.json";
  var TEMPLATE_URL = "widgets/firoza-today-template.json";
  var PLACEHOLDER_URL = "widgets/firoza-today-data.json";

  function supported() {
    return typeof self.widgets !== "undefined" && self.widgets;
  }

  function cachedData() {
    return caches
      .open(CACHE_NAME)
      .then(function (cache) {
        return cache.match(DATA_KEY);
      })
      .then(function (res) {
        return res ? res.text() : null;
      })
      .catch(function () {
        return null;
      });
  }

  function render(widget) {
    if (!supported()) return Promise.resolve();
    var definition = (widget && widget.definition) || {};
    var templateUrl = definition.msAcTemplate || TEMPLATE_URL;
    return Promise.all([
      fetch(templateUrl).then(function (r) {
        return r.text();
      }),
      cachedData().then(function (cached) {
        if (cached) return cached;
        return fetch(definition.data || PLACEHOLDER_URL).then(function (r) {
          return r.text();
        });
      }),
    ])
      .then(function (parts) {
        return self.widgets.updateByTag(TAG, { template: parts[0], data: parts[1] });
      })
      .catch(function () {
        /* Widget host gone / offline: next resume or app open retries. */
      });
  }

  function renderByTag() {
    if (!supported()) return Promise.resolve();
    return self.widgets
      .getByTag(TAG)
      .then(function (widget) {
        return widget ? render(widget) : undefined;
      })
      .catch(function () {
        return undefined;
      });
  }

  self.addEventListener("widgetinstall", function (event) {
    var widget = event.widget;
    event.waitUntil(
      (function () {
        var jobs = [render(widget)];
        // Periodic re-render from the on-device cache (hourly, the
        // manifest "update" period). Registration can be refused
        // (permission/engagement) — the widget still updates on
        // resume and whenever the app posts fresh totals.
        if (self.registration && self.registration.periodicSync) {
          jobs.push(
            self.registration.periodicSync
              .register(TAG, { minInterval: 3600 * 1000 })
              .catch(function () {
                return undefined;
              }),
          );
        }
        return Promise.all(jobs);
      })(),
    );
  });

  self.addEventListener("widgetuninstall", function (event) {
    var widget = event.widget;
    var lastInstance = !widget || !widget.instances || widget.instances.length <= 1;
    if (!lastInstance) return;
    event.waitUntil(
      Promise.all([
        self.registration && self.registration.periodicSync
          ? self.registration.periodicSync.unregister(TAG).catch(function () {
              return undefined;
            })
          : Promise.resolve(),
        // Removing the widget also removes its cached totals.
        caches.delete(CACHE_NAME).catch(function () {
          return undefined;
        }),
      ]),
    );
  });

  self.addEventListener("widgetresume", function (event) {
    event.waitUntil(render(event.widget));
  });

  self.addEventListener("widgetclick", function (event) {
    var url = event.action === "open-dues" ? "/boss" : "/dashboard";
    event.waitUntil(
      self.clients
        .matchAll({ type: "window", includeUncontrolled: true })
        .then(function (clients) {
          for (var i = 0; i < clients.length; i++) {
            if ("focus" in clients[i]) {
              if ("navigate" in clients[i]) clients[i].navigate(url).catch(function () {});
              return clients[i].focus();
            }
          }
          return self.clients.openWindow(url);
        })
        .catch(function () {
          return self.clients.openWindow(url);
        }),
    );
  });

  self.addEventListener("periodicsync", function (event) {
    if (event.tag === TAG) event.waitUntil(renderByTag());
  });

  // A new service worker must re-render already-installed widgets,
  // otherwise the board can keep an empty/stale card.
  self.addEventListener("activate", function (event) {
    event.waitUntil(renderByTag());
  });

  // Fresh totals from the signed-in app page (src/lib/widget-data.ts),
  // and sign-out clearing (H3): drop cached totals and re-render
  // from the placeholder so the next account on this PC never sees
  // the previous account's sales/dues on the Widgets Board.
  self.addEventListener("message", function (event) {
    var msg = event.data;
    if (msg && msg.type === "widget-clear" && msg.tag === TAG) {
      event.waitUntil(
        caches
          .delete(CACHE_NAME)
          .catch(function () {
            return undefined;
          })
          .then(renderByTag),
      );
      return;
    }
    if (!msg || msg.type !== "widget-data" || msg.tag !== TAG || !msg.data) return;
    var body = JSON.stringify(msg.data);
    event.waitUntil(
      caches
        .open(CACHE_NAME)
        .then(function (cache) {
          return cache.put(
            DATA_KEY,
            new Response(body, { headers: { "Content-Type": "application/json" } }),
          );
        })
        .then(renderByTag)
        .catch(function () {
          return undefined;
        }),
    );
  });
})();
