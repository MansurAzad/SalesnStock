import { createFileRoute, Link } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, Download, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { formatCallDuration } from "@/lib/chat-call";
import {
  deleteCallRecording,
  fetchCallRecordings,
  formatRecordingSize,
  formatRecordingTime,
  getRecordingSignedUrl,
  type CallRecordingListItem,
} from "@/lib/call-recording";
import { PageHeader } from "@/components/BranchPicker";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";

/**
 * Call recordings (migration 0085) — Super Admin ONLY.
 *
 * Linked only from the Audit page / Settings, and only rendered for
 * super_admin; anyone else typing the URL gets a plain refusal and
 * no data (the RPC + RLS refuse server-side too). Each connected
 * call normally has two recordings — one recorded on each phone —
 * shown as separate rows saying whose side recorded it. Playback and
 * download use 1-hour signed URLs from the private bucket. Delete
 * removes the storage file and the row. No auto-retention in v1:
 * deleting old recordings is a manual job here.
 */

const PAGE_SIZE = 50;

export const Route = createFileRoute("/_authenticated/call-recordings")({
  head: () => ({
    meta: [
      { title: "Call recordings — Dealer ERP" },
      {
        name: "description",
        content: "Recorded staff audio calls. Super Admin only.",
      },
    ],
  }),
  component: CallRecordingsPage,
});

function CallRecordingsPage() {
  const { t, lang } = useT();
  const { data: me, isLoading: meLoading } = useMe();
  const isSuperAdmin = (me?.roles ?? []).includes("super_admin");

  const [rows, setRows] = useState<CallRecordingListItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [audioUrls, setAudioUrls] = useState<Map<string, string>>(new Map());
  const [busyId, setBusyId] = useState<string | null>(null);
  // Signed URLs live an hour; a page left open past that (or a
  // revoked URL) must refresh on playback error, once per item,
  // instead of showing a dead player.
  const urlRefreshTriedRef = useRef<Set<string>>(new Set());

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const page = await fetchCallRecordings(PAGE_SIZE, 0);
      setRows(page);
      setHasMore(page.length === PAGE_SIZE);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("Could not load call recordings"));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (isSuperAdmin) void load();
  }, [isSuperAdmin, load]);

  const loadMore = async () => {
    setLoadingMore(true);
    try {
      const page = await fetchCallRecordings(PAGE_SIZE, rows.length);
      setRows((current) => [...current, ...page]);
      setHasMore(page.length === PAGE_SIZE);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("Could not load call recordings"));
    } finally {
      setLoadingMore(false);
    }
  };

  const play = async (item: CallRecordingListItem) => {
    setBusyId(item.id);
    try {
      const url = await getRecordingSignedUrl(item.storagePath);
      setAudioUrls((current) => new Map(current).set(item.id, url));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("Could not play this recording"));
    } finally {
      setBusyId(null);
    }
  };

  const download = async (item: CallRecordingListItem) => {
    setBusyId(item.id);
    try {
      // Always a fresh signed URL: the cached playback URL may
      // already be expired.
      const url = await getRecordingSignedUrl(item.storagePath);
      const a = document.createElement("a");
      a.href = url;
      a.download = item.storagePath.split("/").pop() ?? "call-recording";
      a.rel = "noopener";
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("Could not download this recording"));
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (item: CallRecordingListItem) => {
    if (!window.confirm(t("Delete this recording permanently? This cannot be undone."))) {
      return;
    }
    setBusyId(item.id);
    try {
      await deleteCallRecording(item);
      setRows((current) => current.filter((r) => r.id !== item.id));
      toast.success(t("Recording deleted"));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("Could not delete this recording"));
    } finally {
      setBusyId(null);
    }
  };

  if (meLoading) return null;
  if (!isSuperAdmin) {
    return (
      <Card className="p-6 text-sm text-muted-foreground">
        {t("Only Super Admin can see call recordings.")}
      </Card>
    );
  }

  return (
    <div className="max-w-3xl space-y-4">
      <div className="flex items-center gap-2">
        <Link
          to="/audit"
          aria-label={t("Back")}
          className="rounded-md p-2 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ArrowLeft className="h-5 w-5" />
        </Link>
        <PageHeader title={t("Call recordings")} />
      </div>
      <p className="text-sm text-muted-foreground">
        {t(
          "Every connected staff call is recorded on both phones — both sides see the recording notice during the call. Only Super Admin can listen here.",
        )}
      </p>

      {loading ? (
        <p className="py-16 text-center text-sm text-muted-foreground">{t("Loading…")}</p>
      ) : error ? (
        <div className="px-4 py-8 text-center">
          <p className="text-sm font-semibold">{error}</p>
          <button
            type="button"
            onClick={() => void load()}
            className="mt-3 rounded-md border px-3 py-1.5 text-sm font-semibold hover:bg-accent"
          >
            {t("Try again")}
          </button>
        </div>
      ) : rows.length === 0 ? (
        <p className="py-16 text-center text-sm text-muted-foreground">
          {t("No call recordings yet.")}
        </p>
      ) : (
        <>
          <ul className="space-y-3">
            {rows.map((item) => {
              const audioUrl = audioUrls.get(item.id);
              return (
                <li key={item.id}>
                  <Card className="space-y-2 p-4">
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <span className="font-semibold break-words">
                        {item.callerName} → {item.calleeName}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {formatRecordingTime(item.callStartedAt, lang)}
                      </span>
                    </div>
                    <p className="text-sm text-muted-foreground">
                      {t("Recorded on")}{" "}
                      <span className="font-semibold text-foreground">{item.recordedByName}</span>
                      {t("'s phone")} · {formatCallDuration(item.durationSeconds)} ·{" "}
                      {formatRecordingSize(item.sizeBytes)}
                    </p>
                    {audioUrl ? (
                      <audio
                        key={audioUrl}
                        controls
                        autoPlay
                        src={audioUrl}
                        className="w-full"
                        aria-label={`${item.callerName} → ${item.calleeName}`}
                        onError={() => {
                          if (urlRefreshTriedRef.current.has(item.id)) return;
                          urlRefreshTriedRef.current.add(item.id);
                          void getRecordingSignedUrl(item.storagePath)
                            .then((fresh) =>
                              setAudioUrls((current) => new Map(current).set(item.id, fresh)),
                            )
                            .catch(() => {
                              toast.error(t("Could not play this recording"));
                            });
                        }}
                      />
                    ) : (
                      <Button
                        size="sm"
                        disabled={busyId === item.id}
                        onClick={() => void play(item)}
                      >
                        {busyId === item.id ? t("Loading…") : t("Play")}
                      </Button>
                    )}
                    <div className="flex gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busyId === item.id}
                        onClick={() => void download(item)}
                      >
                        <Download className="mr-1 h-4 w-4" /> {t("Download")}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busyId === item.id}
                        onClick={() => void remove(item)}
                        className="text-destructive hover:text-destructive"
                      >
                        <Trash2 className="mr-1 h-4 w-4" /> {t("Delete")}
                      </Button>
                    </div>
                  </Card>
                </li>
              );
            })}
          </ul>
          {hasMore && (
            <div className="text-center">
              <Button variant="outline" disabled={loadingMore} onClick={() => void loadMore()}>
                {loadingMore ? t("Loading…") : t("Load more")}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
