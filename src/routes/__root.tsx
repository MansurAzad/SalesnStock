import { QueryClient } from "@tanstack/react-query";
import { PersistQueryClientProvider } from "@tanstack/react-query-persist-client";
import type { Persister } from "@tanstack/react-query-persist-client";
import { createAsyncStoragePersister } from "@tanstack/query-async-storage-persister";
import { get as idbGet, set as idbSet, del as idbDel } from "idb-keyval";
import {
  Outlet,
  Link,
  createRootRouteWithContext,
  useRouter,
  HeadContent,
  Scripts,
  type ErrorComponentProps,
} from "@tanstack/react-router";
import { useEffect, useRef, type ReactNode } from "react";
import { Toaster } from "@/components/ui/sonner";
import { LangProvider } from "@/lib/i18n";
import { supabase } from "@/integrations/supabase/client";
import { SUPABASE_PROJECT_ID } from "@/integrations/supabase/config";
import { registerOfflineShell } from "@/lib/sw-register";
import { parseOpenChatMessage, queueOpenChat } from "@/lib/open-chat";
import { parseOpenCallMessage, queueOpenCall } from "@/lib/open-call";
import { OPEN_CALL_EVENT, openMessenger } from "@/lib/messenger";
import { installChunkErrorReload, reloadOnceForChunkError } from "@/lib/chunk-error";
import { dropStaleMoneyQueries, persistedCacheOwnerMismatch } from "@/lib/query-invalidation";
import { useMoneyRealtime } from "@/lib/realtime-money";

import appCss from "../styles.css?url";
import { reportLovableError } from "../lib/lovable-error-reporting";

function NotFoundComponent() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <h1 className="text-7xl font-bold text-foreground">404</h1>
        <h2 className="mt-4 text-xl font-semibold text-foreground">Page not found</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          The page you're looking for doesn't exist or has been moved.
        </p>
        <div className="mt-6">
          <Link
            to="/"
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            Go home
          </Link>
        </div>
      </div>
    </div>
  );
}

function ErrorComponent({ error, reset }: ErrorComponentProps) {
  console.error(error);
  const router = useRouter();
  useEffect(() => {
    reportLovableError(error, { boundary: "tanstack_root_error_component" });
    // A tab/PWA left open across a deploy navigates with the old chunk
    // map; the first not-yet-loaded route chunk 404s and lands here.
    // "Try again" would re-import the same missing file, so reload the
    // page once (loop-guarded) to fetch the fresh build instead.
    reloadOnceForChunkError(error);
  }, [error]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <h1 className="text-xl font-semibold tracking-tight text-foreground">
          This page didn't load
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Something went wrong on our end. You can try refreshing or head back home.
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          <button
            onClick={() => {
              router.invalidate();
              reset();
            }}
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            Try again
          </button>
          <a
            href="/"
            className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-accent"
          >
            Go home
          </a>
        </div>
      </div>
    </div>
  );
}

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { name: "theme-color", content: "#04605d" },
      { title: "Mobile Dealer ERP" },
      {
        name: "description",
        content: "Multi-branch mobile retail ERP: IMEI stock, POS, installments and accounts.",
      },
      { property: "og:title", content: "Mobile Dealer ERP" },
      {
        property: "og:description",
        content: "Multi-branch mobile retail ERP: IMEI stock, POS, installments and accounts.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
      { name: "twitter:site", content: "@Lovable" },
    ],
    links: [
      {
        rel: "stylesheet",
        href: appCss,
      },
      { rel: "icon", href: "/favicon.png", type: "image/png" },
      { rel: "apple-touch-icon", href: "/apple-touch-icon.png" },
      { rel: "manifest", href: "/manifest.webmanifest" },
      { rel: "preconnect", href: "https://fonts.googleapis.com" },
      {
        rel: "stylesheet",
        href: "https://fonts.googleapis.com/css2?family=Manrope:wght@400;500;600;700&family=Sora:wght@500;600;700&display=swap",
      },
    ],
    scripts: [
      {
        children:
          "try{var l=localStorage.getItem('lang');if(l==='bn'||l==='en')document.documentElement.lang=l}catch(e){}",
      },
    ],
  }),
  shellComponent: RootShell,
  component: RootComponent,
  notFoundComponent: NotFoundComponent,
  errorComponent: ErrorComponent,
});

function RootShell({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}

const basePersister = createAsyncStoragePersister({
  storage:
    typeof indexedDB === "undefined"
      ? { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} }
      : {
          getItem: (k: string) => idbGet(k),
          setItem: (k: string, v: string) => idbSet(k, v),
          removeItem: (k: string) => idbDel(k),
        },
  key: `erp-query-cache:${SUPABASE_PROJECT_ID}`,
});

// H-1 (audit §6/§8), fix (a): the stock persister's maxAge (7 days) is
// global — it compares the whole blob's save time. Money lists get their
// own 24-hour bound instead: on restore, a money query whose data is older
// than a day is dropped, so a server-side delete can resurface from the
// persisted cache for at most 24 hours (and only while offline — online,
// mount-refetch and the Realtime subscription correct it in seconds).
// Non-money queries pass through untouched and keep the 7-day cache.
// The offline write queue (src/lib/offline.ts) is not touched.
// Which user the persisted cache belongs to. Recorded on sign-in so a
// session replaced WITHOUT a sign-out (another cashier on the shared
// device) is detected and the previous user's cache is never restored.
const CACHE_OWNER_KEY = `erp-query-cache-owner:${SUPABASE_PROJECT_ID}`;
const readCacheOwner = () => {
  try {
    return localStorage.getItem(CACHE_OWNER_KEY);
  } catch {
    return null;
  }
};
const writeCacheOwner = (userId: string | null) => {
  try {
    if (userId) localStorage.setItem(CACHE_OWNER_KEY, userId);
    else localStorage.removeItem(CACHE_OWNER_KEY);
  } catch {
    // Storage refused (private mode): the in-memory check in RootComponent
    // still covers a user change within this page load.
  }
};

const persister: Persister = {
  persistClient: (client) => basePersister.persistClient(client),
  removeClient: () => basePersister.removeClient(),
  restoreClient: async () => {
    const restored = await basePersister.restoreClient();
    if (!restored) return restored;
    const { data } = await supabase.auth.getSession();
    if (persistedCacheOwnerMismatch(readCacheOwner(), data.session?.user.id)) {
      await basePersister.removeClient();
      return undefined;
    }
    return dropStaleMoneyQueries(restored);
  },
};

function RootComponent() {
  const { queryClient } = Route.useRouteContext();
  const router = useRouter();
  useEffect(() => {
    void registerOfflineShell();
    return installChunkErrorReload();
  }, []);
  // Push-notification tap while the app is already open: the SW
  // focuses this window and posts { type: "open-chat", ... }. Listen
  // here (always mounted) rather than only in Messenger, queue the
  // request so it survives the panel/layout not being mounted yet
  // (e.g. signed out on /auth), then ask Messenger to open.
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onSwMessage = (e: MessageEvent) => {
      // Incoming-call push tap: queue + wake the call provider.
      const callReq = parseOpenCallMessage(e.data);
      if (callReq) {
        queueOpenCall(callReq);
        window.dispatchEvent(new CustomEvent(OPEN_CALL_EVENT));
        return;
      }
      // Nightly report push tap: go straight to the reports page
      // (its ?save=1 landing offers/auto-attempts the phone save).
      const msg = e.data as { type?: unknown; url?: unknown } | null;
      if (msg?.type === "open-nightly-report" && typeof msg.url === "string") {
        const target = new URL(msg.url, window.location.origin);
        if (target.origin === window.location.origin) {
          window.location.assign(target.pathname + target.search);
        }
        return;
      }
      const req = parseOpenChatMessage(e.data);
      if (!req) return;
      queueOpenChat(req);
      openMessenger(req.conversationId, { reply: req.reply });
    };
    navigator.serviceWorker.addEventListener("message", onSwMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onSwMessage);
  }, []);
  // H-1, fix (c): a money row deleted anywhere (SQL Editor, another
  // device) invalidates the money lists on this device via Realtime.
  // Needs the tables in the supabase_realtime publication — see
  // src/lib/realtime-money.ts for the one-time SQL.
  useMoneyRealtime(queryClient);
  const cacheOwnerRef = useRef<string | null>(readCacheOwner());
  useEffect(() => {
    const clearPersistedCache = () => {
      // Never restore/keep the previous user's cached data on this device.
      // The offline queue is kept: it holds sales that have not reached the
      // server yet, and every entry carries the user who made it, so the next
      // cashier on this device neither sees nor syncs them.
      queryClient.clear();
      void persister.removeClient();
    };
    const noteUser = (userId: string | null) => {
      if (persistedCacheOwnerMismatch(cacheOwnerRef.current, userId)) {
        clearPersistedCache();
      }
      cacheOwnerRef.current = userId;
      writeCacheOwner(userId);
    };
    // Covers a session replaced while the app was closed (restoreClient
    // also refuses the stale blob; this clears anything already in memory).
    void supabase.auth
      .getSession()
      .then(({ data }) => {
        if (data.session) noteUser(data.session.user.id);
      })
      .catch(() => undefined);
    const { data } = supabase.auth.onAuthStateChange((event, session) => {
      if (event !== "SIGNED_IN" && event !== "SIGNED_OUT" && event !== "USER_UPDATED") return;
      router.invalidate();
      if (event === "SIGNED_OUT") {
        clearPersistedCache();
        cacheOwnerRef.current = null;
        writeCacheOwner(null);
        return;
      }
      // SIGNED_IN / USER_UPDATED: clear first if this is a different user
      // than the cache owner (no sign-out in between), then refetch.
      noteUser(session?.user.id ?? null);
      queryClient.invalidateQueries();
    });
    return () => data.subscription.unsubscribe();
  }, [router, queryClient]);

  return (
    <PersistQueryClientProvider
      client={queryClient}
      // maxAge stays 7 days for non-money queries; money lists are bounded
      // to 24 hours by the restore filter above (dropStaleMoneyQueries).
      // buster v3: the pre-fix persisted cache may hold rows deleted on the
      // server (H-1), so it is discarded once on upgrade instead of being
      // trusted for up to 7 more days.
      // buster v4: the Accounts manual-income query used to persist a Set,
      // which JSON degraded to {} in IndexedDB and crashed Accounts on
      // reload for HQ users. Discard those poisoned caches once.
      // buster v5 (0106): the sales due/policy badge queries persisted a
      // Map the same way and crashed Sales on reload; they now persist a
      // plain record. Discard the poisoned caches once.
      persistOptions={{ persister, maxAge: 1000 * 60 * 60 * 24 * 7, buster: "v5" }}
    >
      {/* Required: nested routes render here. Removing <Outlet /> breaks all child routes. */}
      <LangProvider>
        <Outlet />
        <Toaster richColors />
      </LangProvider>
    </PersistQueryClientProvider>
  );
}
