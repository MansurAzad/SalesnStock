import { QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen";
import { captureOpenChatFromUrl } from "./lib/open-chat";
import { captureOpenCallFromUrl } from "./lib/open-call";

export const getRouter = () => {
  // Notification tap cold start (/?chat=<id>): capture into the
  // pending-open queue BEFORE the index route redirects and drops
  // the query string. No-op on the server / without the param.
  captureOpenChatFromUrl();
  // Incoming-call push tap cold start (/?call=<id>): same capture,
  // before the redirect drops it. The call provider consumes it.
  captureOpenCallFromUrl();
  const queryClient = new QueryClient({
    defaultOptions: {
      // Queries pause while offline (navigator.onLine) so saved data is shown instead of being wiped.
      // Cached data is kept (and saved on the device) so pages still open without internet.
      // The 7-day gcTime here is the default for NON-money queries only: money
      // lists override it per query with MONEY_CACHE_TTL_MS (24h) from
      // src/lib/query-invalidation.ts (H-1), so a server-side delete cannot
      // sit in the cache for a week. Do not lower this global value — it is
      // what keeps master data (branches, settings) available offline.
      queries: { gcTime: 1000 * 60 * 60 * 24 * 7, retry: 1 },
      mutations: { networkMode: "always" },
    },
  });

  const router = createRouter({
    routeTree,
    context: { queryClient },
    scrollRestoration: true,
    defaultPreloadStaleTime: 0,
  });

  return router;
};
