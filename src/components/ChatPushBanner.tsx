import { useCallback, useEffect, useState } from "react";
import { Bell, BellOff, X } from "lucide-react";
import { toast } from "sonner";
import {
  disablePushNotifications,
  dismissPushPrompt,
  enablePushNotifications,
  getPushUiState,
  type PushUiState,
} from "@/lib/push";
import { useT } from "@/lib/i18n";

/**
 * Notification enable/disable strip at the top of the chat list.
 * Plain Bangla-first wording for non-technical staff; every state is
 * explained in one line. "Later" hides it for 30 days (never nags).
 * Unsupported/unconfigured devices see nothing at all — chat simply
 * works as before.
 */
export function ChatPushBanner() {
  const { t } = useT();
  const [state, setState] = useState<PushUiState | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setState(await getPushUiState());
    } catch {
      setState("unsupported");
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (state === null || state === "unsupported" || state === "unconfigured") return null;
  if (state === "dismissed") return null;

  const enable = async () => {
    setBusy(true);
    try {
      const next = await enablePushNotifications();
      setState(next);
      if (next === "enabled") toast.success(t("Notifications are on"));
      else if (next === "blocked") toast.error(t("Notifications are blocked on this phone"));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("Could not turn on notifications"));
      void refresh();
    } finally {
      setBusy(false);
    }
  };

  const disable = async () => {
    setBusy(true);
    try {
      setState(await disablePushNotifications());
      toast.success(t("Notifications are off"));
    } finally {
      setBusy(false);
    }
  };

  if (state === "enabled") {
    return (
      <div className="flex items-center gap-2 border-b bg-muted/40 px-4 py-2">
        <Bell className="h-4 w-4 shrink-0 text-primary" />
        <p className="min-w-0 flex-1 text-sm">{t("Notifications are on for this phone")}</p>
        <button
          type="button"
          disabled={busy}
          onClick={() => void disable()}
          className="shrink-0 rounded-md border px-2.5 py-1 text-sm font-semibold hover:bg-accent disabled:opacity-50"
        >
          {t("Turn off")}
        </button>
      </div>
    );
  }

  if (state === "blocked") {
    return (
      <div className="flex items-center gap-2 border-b bg-muted/40 px-4 py-2">
        <BellOff className="h-4 w-4 shrink-0 text-muted-foreground" />
        <p className="min-w-0 flex-1 text-sm text-muted-foreground">
          {t("Notifications are blocked on this phone — allow them in the phone settings")}
        </p>
      </div>
    );
  }

  // prompt
  return (
    <div className="flex items-center gap-2 border-b bg-primary/5 px-4 py-2.5">
      <Bell className="h-5 w-5 shrink-0 text-primary" />
      <p className="min-w-0 flex-1 text-sm">
        {t("Turn on notifications to know when a message arrives")}
      </p>
      <button
        type="button"
        disabled={busy}
        onClick={() => void enable()}
        className="shrink-0 rounded-md bg-primary px-3 py-1.5 text-sm font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-50"
      >
        {t("Turn on")}
      </button>
      <button
        type="button"
        aria-label={t("Later")}
        title={t("Later")}
        onClick={() => {
          dismissPushPrompt();
          setState("dismissed");
        }}
        className="shrink-0 rounded-md p-1.5 text-muted-foreground hover:bg-accent"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}
