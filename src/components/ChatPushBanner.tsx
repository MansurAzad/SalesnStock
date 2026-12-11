import { useCallback, useEffect, useState } from "react";
import { Bell, BellOff, Send, X } from "lucide-react";
import { toast } from "sonner";
import {
  dismissPushPrompt,
  enablePushNotifications,
  ensurePushSubscription,
  getPushDiagnostics,
  pushBannerVisible,
  pushErrorGuidanceKey,
  sendTestPush,
  type PushDiagnostics,
  type PushTestResult,
} from "@/lib/push";
import { useT } from "@/lib/i18n";

/**
 * Notification strip at the top of the chat list. Notifications stay
 * always on from the app side (user requirement 2026-12-12): once
 * enabled and saved on the server this renders nothing — no text, no
 * on/off button, no test button. It only appears when action is
 * needed (not enabled, blocked, granted-but-not-saved, repair error),
 * where the test button pinpoints the failing step in plain language.
 */
export function ChatPushBanner() {
  const { t } = useT();
  const [diag, setDiag] = useState<PushDiagnostics | null>(null);
  const [busy, setBusy] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      let next = await getPushDiagnostics();
      // Always-on self-heal: permission granted but not saved (or a
      // stale error) — silently re-save/repair, then re-check. Only
      // if repair fails does the banner stay visible with the error.
      if (next.permission === "granted" && (next.savedInDb !== true || next.lastError)) {
        await ensurePushSubscription();
        next = await getPushDiagnostics();
      }
      setDiag(next);
    } catch {
      setDiag(null);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (diag === null) return null;
  const { state } = diag;
  if (!pushBannerVisible(diag)) return null;

  const enable = async () => {
    setBusy(true);
    setTestResult(null);
    try {
      const next = await enablePushNotifications();
      if (next === "enabled") toast.success(t("Notifications are on"));
      else if (next === "blocked") toast.error(t("Notifications are blocked on this phone"));
    } catch (e) {
      const message = e instanceof Error ? e.message : "";
      const guidance = message ? pushErrorGuidanceKey(message) : null;
      toast.error(guidance ? t(guidance) : message || t("Could not turn on notifications"));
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
          ? t("the saved subscription had expired — tap Turn on again")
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

  const errorGuidance = diag.lastError ? pushErrorGuidanceKey(diag.lastError) : null;
  const errorLine = diag.lastError ? (
    <div className="w-full">
      {errorGuidance ? (
        <p className="text-sm font-medium text-destructive">{t(errorGuidance)}</p>
      ) : null}
      <p className="text-xs text-muted-foreground">
        {t("Last error")}: {diag.lastError}
      </p>
    </div>
  ) : null;

  if (state === "enabled") {
    // Enabled but not saved on the server, or a repair error — the
    // only enabled sub-state that stays visible (see pushBannerVisible).
    return (
      <div className="flex flex-wrap items-center gap-2 border-b bg-primary/5 px-4 py-2.5">
        <Bell className="h-5 w-5 shrink-0 text-primary" />
        <p className="min-w-0 flex-1 text-sm">
          {t("Notifications are allowed but this phone is not saved yet — tap Turn on to finish")}
        </p>
        <button
          type="button"
          disabled={busy}
          onClick={() => void enable()}
          className="shrink-0 rounded-md bg-primary px-3 py-1.5 text-sm font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-50"
        >
          {t("Turn on")}
        </button>
        {testButton}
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
