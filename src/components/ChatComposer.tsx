import { useState } from "react";
import { Mic, Send, X } from "lucide-react";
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
  onTyping,
  disabled,
}: {
  replyTo: ReplyTarget | null;
  onCancelReply: () => void;
  onSendText: (body: string) => Promise<void>;
  onSendVoice: (blob: Blob, seconds: number) => Promise<void>;
  onTyping: () => void;
  disabled?: boolean;
}) {
  const { t } = useT();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);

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

  if (recording) {
    return (
      <div className="border-t px-3 py-2">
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
    <div className="border-t px-3 py-2">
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
          className="max-h-32 min-h-10 flex-1 resize-none rounded-md border bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
        />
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
