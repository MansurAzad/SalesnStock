import { useCallback, useEffect, useState } from "react";
import { Bell, BellOff, Send, X } from "lucide-react";
import { toast } from "sonner";
import {
  disablePushNotifications,
  dismissPushPrompt,
  enablePushNotifications,
  getPushDiagnostics,
  sendTestPush,
  type PushDiagnostics,
  type PushTestResult,
} from "@/lib/push";
import { useT } from "@/lib/i18n";

/**
 * Notification enable/disable + self-test strip at the top of the
 * chat list. Plain Bangla-first wording. The first phone test failed
 * silently, so this strip now shows the real state (permission,
 * subscription saved or not, last error) and a test button whose
 * result pinpoints the failing step in plain language.
 */
export function ChatPushBanner() {
  const { t } = useT();
  const [diag, setDiag] = useState<PushDiagnostics | null>(null);
  const [busy, setBusy] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setDiag(await getPushDiagnostics());
    } catch {
      setDiag(null);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (diag === null) return null;
  const { state } = diag;
  if (state === "unsupported" || state === "unconfigured" || state === "dismissed") return null;

  const enable = async () => {
    setBusy(true);
    setTestResult(null);
    try {
      const next = await enablePushNotifications();
      if (next === "enabled") toast.success(t("Notifications are on"));
      else if (next === "blocked") toast.error(t("Notifications are blocked on this phone"));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("Could not turn on notifications"));
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  const disable = async () => {
    setBusy(true);
    try {
      await disablePushNotifications();
      toast.success(t("Notifications are off"));
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  const describeTest = (r: PushTestResult): string => {
    if (!r.configured) {
      return `${t("Push is not configured on the server")} (${(r.missing ?? []).join(", ")})`;
    }
    if (r.problem) return `${t("Server problem")}: ${r.problem}`;
    if (r.subscriptions === 0) {
      return t("No device is saved for notifications on this account — tap Turn on first");
    }
    if (r.sent > 0) {
      return `${t("Test sent")} ✓ (${r.sent}/${r.subscriptions}) — ${t("if nothing arrived on the phone, check the phone notification and battery settings")}`;
    }
    const first = r.attempts[0];
    const status = first ? `HTTP ${first.status}` : "";
    const hint =
      first && (first.status === 401 || first.status === 403)
        ? t("the VAPID keys on the server do not match this phone's subscription")
        : first && (first.status === 404 || first.status === 410)
          ? t("the saved subscription had expired — tap Turn off, then Turn on again")
          : (first?.error ?? "");
    return `${t("Test failed")} ${status} — ${hint}`;
  };

  const runTest = async () => {
    setBusy(true);
    setTestResult(null);
    try {
      // Make sure this device is subscribed+saved before testing.
      if (diag.permission === "granted" && diag.savedInDb !== true) {
        await enablePushNotifications().catch(() => undefined);
      }
      const result = await sendTestPush();
      setTestResult(describeTest(result));
    } catch (e) {
      setTestResult(
        `${t("Test failed")} — ${e instanceof Error ? e.message : t("Could not turn on notifications")}`,
      );
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  const testButton = (
    <button
      type="button"
      disabled={busy}
      onClick={() => void runTest()}
      className="flex shrink-0 items-center gap-1 rounded-md border px-2.5 py-1 text-sm font-semibold hover:bg-accent disabled:opacity-50"
    >
      <Send className="h-3.5 w-3.5" />
      {t("Send test notification")}
    </button>
  );

  const resultLine = testResult ? (
    <p className="w-full text-sm font-medium" role="status">
      {testResult}
    </p>
  ) : null;

  const errorLine =
    diag.lastError && state !== "enabled" ? (
      <p className="w-full text-xs text-destructive">
        {t("Last error")}: {diag.lastError}
      </p>
    ) : null;

  if (state === "enabled") {
    return (
      <div className="flex flex-wrap items-center gap-2 border-b bg-muted/40 px-4 py-2">
        <Bell className="h-4 w-4 shrink-0 text-primary" />
        <p className="min-w-0 flex-1 text-sm">
          {t("Notifications are on for this phone")}
          {diag.savedInDb === false
            ? ` — ${t("but this phone is not saved on the server yet")}`
            : diag.savedInDb === true
              ? ` — ${t("saved on the server")}`
              : ""}
        </p>
        {testButton}
        <button
          type="button"
          disabled={busy}
          onClick={() => void disable()}
          className="shrink-0 rounded-md border px-2.5 py-1 text-sm font-semibold hover:bg-accent disabled:opacity-50"
        >
          {t("Turn off")}
        </button>
        {resultLine}
        {errorLine}
      </div>
    );
  }

  if (state === "blocked") {
    return (
      <div className="flex flex-wrap items-center gap-2 border-b bg-muted/40 px-4 py-2">
        <BellOff className="h-4 w-4 shrink-0 text-muted-foreground" />
        <p className="min-w-0 flex-1 text-sm text-muted-foreground">
          {t("Notifications are blocked on this phone — allow them in the phone settings")}
        </p>
        {errorLine}
      </div>
    );
  }

  // prompt (includes permission granted but subscription not saved)
  return (
    <div className="flex flex-wrap items-center gap-2 border-b bg-primary/5 px-4 py-2.5">
      <Bell className="h-5 w-5 shrink-0 text-primary" />
      <p className="min-w-0 flex-1 text-sm">
        {diag.permission === "granted"
          ? t("Notifications are allowed but this phone is not saved yet — tap Turn on to finish")
          : t("Turn on notifications to know when a message arrives")}
      </p>
      <button
        type="button"
        disabled={busy}
        onClick={() => void enable()}
        className="shrink-0 rounded-md bg-primary px-3 py-1.5 text-sm font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-50"
      >
        {t("Turn on")}
      </button>
      {diag.permission === "granted" ? testButton : null}
      <button
        type="button"
        aria-label={t("Later")}
        title={t("Later")}
        onClick={() => {
          dismissPushPrompt();
          setDiag({ ...diag, state: "dismissed" });
        }}
        className="shrink-0 rounded-md p-1.5 text-muted-foreground hover:bg-accent"
      >
        <X className="h-4 w-4" />
      </button>
      {resultLine}
      {errorLine}
    </div>
  );
}
