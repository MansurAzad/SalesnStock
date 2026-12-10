import { useEffect, useState } from "react";
import { Download, FileText, X } from "lucide-react";
import { CHAT_MEDIA_BUCKET, formatFileSize, getSignedChatUrl, type ChatMessage } from "@/lib/chat";
import { useT } from "@/lib/i18n";
import { Dialog, DialogContent } from "@/components/ui/dialog";

/**
 * Image/file message display (v2 feature 6). `file_url` is a storage
 * PATH in the private 'chat-media' bucket, so a signed URL is fetched
 * on demand and cached per path for an hour (see getSignedChatUrl in
 * src/lib/chat.ts). Images show a thumbnail; tapping it opens the
 * full photo. Files show name + size with a download link.
 */
export function MediaBubble({ message }: { message: ChatMessage }) {
  const { t } = useT();
  const [url, setUrl] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState(false);

  useEffect(() => {
    if (message.deleted_at || !message.file_url) return;
    let cancelled = false;
    void getSignedChatUrl(CHAT_MEDIA_BUCKET, message.file_url)
      .then((signed) => {
        if (!cancelled) setUrl(signed);
      })
      .catch((e: unknown) => {
        if (!cancelled) setLoadError(e instanceof Error ? e.message : t("Could not load the file"));
      });
    return () => {
      cancelled = true;
    };
  }, [message, t]);

  if (message.deleted_at) {
    return <p className="text-sm italic opacity-70">{t("This message was deleted")}</p>;
  }
  if (!message.file_url) {
    return <p className="text-sm italic opacity-70">{t("Could not load the file")}</p>;
  }
  if (loadError) {
    return <p className="text-sm text-destructive">{loadError}</p>;
  }

  if (message.kind === "image") {
    return (
      <>
        <button
          type="button"
          onClick={() => url && setLightbox(true)}
          disabled={!url}
          aria-label={t("View photo")}
          className="block max-w-56 overflow-hidden rounded-lg disabled:opacity-40 sm:max-w-64"
        >
          {url ? (
            <img
              src={url}
              alt={message.file_name ?? t("Photo")}
              className="max-h-48 w-full object-cover"
            />
          ) : (
            <span className="block h-24 w-56 animate-pulse rounded-lg bg-primary/20" />
          )}
        </button>
        <Dialog open={lightbox} onOpenChange={setLightbox}>
          <DialogContent className="max-w-[95vw] border-0 bg-transparent p-0 shadow-none sm:max-w-2xl">
            <button
              type="button"
              onClick={() => setLightbox(false)}
              aria-label={t("Close")}
              className="absolute top-2 right-2 z-10 rounded-full bg-black/60 p-2 text-white"
            >
              <X className="h-4 w-4" />
            </button>
            {url && (
              <img
                src={url}
                alt={message.file_name ?? t("Photo")}
                className="max-h-[85dvh] w-full rounded-lg object-contain"
              />
            )}
          </DialogContent>
        </Dialog>
      </>
    );
  }

  return (
    <span className="flex min-w-44 items-center gap-2">
      <FileText className="h-5 w-5 shrink-0 opacity-80" aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="block max-w-44 truncate text-sm font-semibold sm:max-w-56">
          {message.file_name ?? t("File")}
        </span>
        <span className="block text-xs opacity-80">{formatFileSize(message.file_size)}</span>
      </span>
      {url ? (
        <a
          href={url}
          download={message.file_name ?? undefined}
          target="_blank"
          rel="noreferrer"
          aria-label={t("Download file")}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/15 hover:bg-primary/25"
        >
          <Download className="h-4 w-4" />
        </a>
      ) : (
        <span className="h-8 w-8 shrink-0 animate-pulse rounded-full bg-primary/20" />
      )}
    </span>
  );
}
