import { useEffect, useRef, useState } from "react";
import { FileUp, ImagePlus, Mic, Paperclip, Send, X } from "lucide-react";
import { CHAT_MAX_TEXT_LENGTH } from "@/lib/chat";
import { useT } from "@/lib/i18n";
import { VoiceRecorder } from "./VoiceRecorder";

export interface ReplyTarget {
  id: string;
  senderName: string;
  preview: string;
}

/**
 * Message composer: multi-line text (Enter sends, Shift+Enter is a
 * newline, 4000 characters max) plus the mic button, which swaps the
 * input for the voice recorder. Send failures are shown inline under
 * the input instead of crashing the panel.
 */
export function ChatComposer({
  replyTo,
  onCancelReply,
  onSendText,
  onSendVoice,
  onSendMedia,
  onTyping,
  disabled,
  autoFocus,
}: {
  replyTo: ReplyTarget | null;
  onCancelReply: () => void;
  onSendText: (body: string) => Promise<void>;
  onSendVoice: (blob: Blob, seconds: number) => Promise<void>;
  /** Optional: when present, an attach button offers photo/file sending. */
  onSendMedia?: (file: File) => Promise<void>;
  onTyping: () => void;
  disabled?: boolean;
  /** Focus the input on mount (notification Reply action). */
  autoFocus?: boolean | undefined;
}) {
  const { t } = useT();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);

  // Reply-from-notification: focus once mounted. A short retry
  // covers the panel slide-in / keyboard timing on Android; the
  // platform decides whether the keyboard actually opens.
  useEffect(() => {
    if (!autoFocus) return;
    textareaRef.current?.focus();
    const id = setTimeout(() => textareaRef.current?.focus(), 350);
    return () => clearTimeout(id);
  }, [autoFocus]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const send = async () => {
    const body = text.trim();
    if (!body || sending || disabled) return;
    setSending(true);
    setError(null);
    try {
      await onSendText(body);
      setText("");
    } catch (e) {
      setError(e instanceof Error ? e.message : t("Could not send the message"));
    } finally {
      setSending(false);
    }
  };

  const sendVoice = async (blob: Blob, seconds: number) => {
    setSending(true);
    setError(null);
    try {
      await onSendVoice(blob, seconds);
      setRecording(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("Could not send the message"));
      setRecording(false);
    } finally {
      setSending(false);
    }
  };

  const sendMedia = async (file: File | undefined | null) => {
    if (!file || !onSendMedia) return;
    setAttachOpen(false);
    setSending(true);
    setError(null);
    try {
      await onSendMedia(file);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("Could not send the file"));
    } finally {
      setSending(false);
    }
  };

  if (recording) {
    return (
      <div className="border-t px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
        <VoiceRecorder
          sending={sending}
          onSend={(blob, seconds) => void sendVoice(blob, seconds)}
          onCancel={() => setRecording(false)}
        />
        {error && <p className="mt-1 text-xs text-destructive">{error}</p>}
      </div>
    );
  }

  return (
    <div className="border-t px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
      {replyTo && (
        <div className="mb-2 flex items-center gap-2 rounded-md bg-accent/60 px-3 py-1.5 text-xs">
          <span className="min-w-0 flex-1 truncate">
            <span className="font-semibold">{replyTo.senderName}</span>
            <span className="text-muted-foreground"> · {replyTo.preview}</span>
          </span>
          <button type="button" onClick={onCancelReply} aria-label={t("Cancel reply")}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      <div className="flex items-end gap-2">
        <textarea
          ref={textareaRef}
          value={text}
          onChange={(e) => {
            setText(e.target.value.slice(0, CHAT_MAX_TEXT_LENGTH));
            onTyping();
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          rows={1}
          maxLength={CHAT_MAX_TEXT_LENGTH}
          placeholder={t("Type a message")}
          aria-label={t("Type a message")}
          disabled={disabled || sending}
          className="max-h-32 min-h-10 flex-1 resize-none rounded-md border bg-background px-3 py-2 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
        />
        {onSendMedia && (
          <span className="relative shrink-0">
            <button
              type="button"
              onClick={() => setAttachOpen((o) => !o)}
              disabled={disabled || sending}
              aria-label={t("Attach a photo or file")}
              aria-expanded={attachOpen}
              className="flex h-10 w-10 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
            >
              <Paperclip className="h-5 w-5" />
            </button>
            {attachOpen && (
              <>
                <span
                  className="fixed inset-0 z-10"
                  onClick={() => setAttachOpen(false)}
                  aria-hidden
                />
                <span className="absolute bottom-12 left-0 z-20 flex w-44 flex-col gap-1 rounded-md border bg-card p-1 shadow-lg">
                  <button
                    type="button"
                    onClick={() => photoInputRef.current?.click()}
                    className="flex items-center gap-2 rounded px-2 py-2 text-left text-sm font-semibold hover:bg-accent"
                  >
                    <ImagePlus className="h-4 w-4" /> {t("Photo")}
                  </button>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="flex items-center gap-2 rounded px-2 py-2 text-left text-sm font-semibold hover:bg-accent"
                  >
                    <FileUp className="h-4 w-4" /> {t("File")}
                  </button>
                </span>
              </>
            )}
            <input
              ref={photoInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              aria-hidden
              tabIndex={-1}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                void sendMedia(file);
              }}
            />
            <input
              ref={fileInputRef}
              type="file"
              className="hidden"
              aria-hidden
              tabIndex={-1}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                void sendMedia(file);
              }}
            />
          </span>
        )}
        <button
          type="button"
          onClick={() => setRecording(true)}
          disabled={disabled || sending}
          aria-label={t("Record voice message")}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
        >
          <Mic className="h-5 w-5" />
        </button>
        <button
          type="button"
          onClick={() => void send()}
          disabled={disabled || sending || text.trim().length === 0}
          aria-label={t("Send")}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground disabled:opacity-40"
        >
          <Send className="h-4 w-4" />
        </button>
      </div>
      <div className="mt-1 flex items-center justify-between gap-2 text-xs">
        <span className="min-w-0 flex-1 truncate text-destructive">{error ?? ""}</span>
        {text.length > CHAT_MAX_TEXT_LENGTH - 500 && (
          <span className="shrink-0 text-muted-foreground tabular">
            {text.length}/{CHAT_MAX_TEXT_LENGTH}
          </span>
        )}
      </div>
    </div>
  );
}
