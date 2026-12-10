import { useEffect, useRef, useState } from "react";
import { Send, Square, X } from "lucide-react";
import { formatVoiceSeconds } from "@/lib/chat";
import { useT } from "@/lib/i18n";

/** Voice recordings stop themselves at 5 minutes. */
export const VOICE_MAX_SECONDS = 300;

type RecorderState = "starting" | "recording" | "denied" | "unsupported" | "error";

/**
 * Records a voice message with MediaRecorder (webm/opus when the
 * browser supports it, otherwise the browser default — Chrome on
 * Android in the installed PWA records webm/opus). Recording starts
 * as soon as this mounts: the mic button already means "record".
 * Send stops the recorder and hands the Blob + seconds to the caller;
 * cancel discards the recording.
 */
export function VoiceRecorder({
  onSend,
  onCancel,
  sending,
}: {
  onSend: (blob: Blob, seconds: number) => Promise<void> | void;
  onCancel: () => void;
  sending?: boolean;
}) {
  const { t } = useT();
  const [state, setState] = useState<RecorderState>("starting");
  const [seconds, setSeconds] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const secondsRef = useRef(0);
  const sendOnStopRef = useRef(false);
  const startedRef = useRef(false);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    if (typeof window.MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setState("unsupported");
      return;
    }
    let cancelled = false;
    void navigator.mediaDevices
      .getUserMedia({ audio: true })
      .then((stream) => {
        if (cancelled) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        streamRef.current = stream;
        const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
          ? "audio/webm;codecs=opus"
          : undefined;
        const recorder = mimeType
          ? new MediaRecorder(stream, { mimeType })
          : new MediaRecorder(stream);
        recorderRef.current = recorder;
        chunksRef.current = [];
        recorder.ondataavailable = (e) => {
          if (e.data.size > 0) chunksRef.current.push(e.data);
        };
        recorder.onstop = () => {
          for (const track of stream.getTracks()) track.stop();
          if (!sendOnStopRef.current) return;
          const blob = new Blob(chunksRef.current, {
            type: recorder.mimeType || "audio/webm",
          });
          void onSend(blob, secondsRef.current);
        };
        recorder.start(250);
        setState("recording");
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        if (e instanceof DOMException && e.name === "NotAllowedError") {
          setState("denied");
        } else {
          setState("error");
          setError(e instanceof Error ? e.message : t("Could not start recording"));
        }
      });
    return () => {
      cancelled = true;
      try {
        recorderRef.current?.stop();
      } catch {
        /* never started */
      }
      for (const track of streamRef.current?.getTracks() ?? []) track.stop();
    };
    // onSend is stable from the parent (a useCallback); recording must
    // start exactly once, so it is intentionally not a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Live timer; auto-stop at the 5-minute cap.
  useEffect(() => {
    if (state !== "recording") return;
    const id = setInterval(() => {
      secondsRef.current += 1;
      setSeconds(secondsRef.current);
      if (secondsRef.current >= VOICE_MAX_SECONDS) {
        sendOnStopRef.current = true;
        try {
          recorderRef.current?.stop();
        } catch {
          /* already stopped */
        }
      }
    }, 1000);
    return () => clearInterval(id);
  }, [state]);

  const stopAndSend = () => {
    sendOnStopRef.current = true;
    try {
      recorderRef.current?.stop();
    } catch {
      /* already stopped */
    }
  };

  const cancel = () => {
    sendOnStopRef.current = false;
    try {
      recorderRef.current?.stop();
    } catch {
      /* already stopped */
    }
    for (const track of streamRef.current?.getTracks() ?? []) track.stop();
    onCancel();
  };

  if (state === "denied") {
    return (
      <div className="flex items-center gap-2 rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm">
        <span className="min-w-0 flex-1">
          {t("Microphone access was denied — allow microphone permission to send voice messages")}
        </span>
        <button type="button" onClick={onCancel} aria-label={t("Close")}>
          <X className="h-4 w-4" />
        </button>
      </div>
    );
  }

  if (state === "unsupported" || state === "error") {
    return (
      <div className="flex items-center gap-2 rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm">
        <span className="min-w-0 flex-1">
          {state === "unsupported"
            ? t("Voice recording is not supported on this device")
            : (error ?? t("Could not start recording"))}
        </span>
        <button type="button" onClick={onCancel} aria-label={t("Close")}>
          <X className="h-4 w-4" />
        </button>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2 rounded-md border bg-card px-3 py-2">
      <span className="h-2.5 w-2.5 shrink-0 animate-pulse rounded-full bg-destructive" />
      <span className="min-w-0 flex-1 text-sm font-semibold tabular">
        {state === "starting" ? t("Starting…") : t("Recording…")} {formatVoiceSeconds(seconds)}
        <span className="ml-1 font-normal text-muted-foreground">
          / {formatVoiceSeconds(VOICE_MAX_SECONDS)}
        </span>
      </span>
      <button
        type="button"
        onClick={cancel}
        disabled={sending}
        aria-label={t("Cancel recording")}
        className="rounded-md p-2 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
      >
        <X className="h-5 w-5" />
      </button>
      <button
        type="button"
        onClick={stopAndSend}
        disabled={state !== "recording" || sending}
        aria-label={t("Stop recording")}
        className="rounded-md p-2 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
      >
        <Square className="h-5 w-5" />
      </button>
      <button
        type="button"
        onClick={stopAndSend}
        disabled={state !== "recording" || sending}
        aria-label={t("Send voice message")}
        className="flex h-9 w-9 items-center justify-center rounded-full bg-primary text-primary-foreground disabled:opacity-40"
      >
        <Send className="h-4 w-4" />
      </button>
    </div>
  );
}
