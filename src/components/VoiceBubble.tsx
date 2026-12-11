import { useEffect, useRef, useState } from "react";
import { Pause, Play } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { CHAT_VOICE_BUCKET, formatVoiceSeconds, type ChatMessage } from "@/lib/chat";
import { useT } from "@/lib/i18n";

/**
 * Voice message playback. `voice_url` on the message is a storage PATH
 * in the private 'chat-voice' bucket, not a playable URL, so a signed
 * URL is fetched on demand and cached per message id for an hour
 * (the same lifetime as the signed URL itself).
 */

// message id -> { signed url, expiry epoch ms }
const signedUrlCache = new Map<string, { url: string; expiresAt: number }>();

async function signedUrlFor(message: ChatMessage): Promise<string> {
  if (!message.voice_url) throw new Error("No voice recording");
  const cached = signedUrlCache.get(message.id);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.url;
  const { data, error } = await supabase.storage
    .from(CHAT_VOICE_BUCKET)
    .createSignedUrl(message.voice_url, 3600);
  if (error || !data?.signedUrl) {
    throw new Error(error?.message || "Could not load the voice message");
  }
  signedUrlCache.set(message.id, {
    url: data.signedUrl,
    expiresAt: Date.now() + 3600_000,
  });
  return data.signedUrl;
}

export function VoiceBubble({ message }: { message: ChatMessage }) {
  const { t } = useT();
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [src, setSrc] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(message.voice_seconds ?? 0);

  useEffect(() => {
    if (message.deleted_at || !message.voice_url) return;
    let cancelled = false;
    void signedUrlFor(message)
      .then((url) => {
        if (!cancelled) setSrc(url);
      })
      .catch((e: unknown) => {
        if (!cancelled)
          setLoadError(e instanceof Error ? e.message : "Could not load the voice message");
      });
    return () => {
      cancelled = true;
    };
  }, [message]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !src) return;
    const onTime = () => setPosition(audio.currentTime);
    const onMeta = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        setDuration(Math.round(audio.duration));
      }
    };
    const onEnd = () => {
      setPlaying(false);
      setPosition(0);
    };
    audio.addEventListener("timeupdate", onTime);
    audio.addEventListener("loadedmetadata", onMeta);
    audio.addEventListener("ended", onEnd);
    return () => {
      audio.removeEventListener("timeupdate", onTime);
      audio.removeEventListener("loadedmetadata", onMeta);
      audio.removeEventListener("ended", onEnd);
    };
  }, [src]);

  if (message.deleted_at) {
    return <p className="text-sm italic opacity-70">{t("This message was deleted")}</p>;
  }

  const toggle = async () => {
    if (playing) {
      audioRef.current?.pause();
      setPlaying(false);
      return;
    }
    try {
      // One tap must play even if the prefetch has not landed (or
      // failed): fetch the signed URL on demand, then play. The
      // <audio> element mounts once src is set, so wait a frame for
      // the ref before calling play().
      if (!src) {
        const url = await signedUrlFor(message);
        setLoadError(null);
        setSrc(url);
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      const audio = audioRef.current;
      if (!audio) return;
      await audio.play();
      setPlaying(true);
    } catch {
      setLoadError(t("Could not play this voice message"));
    }
  };

  const seek = (e: React.MouseEvent<HTMLDivElement>) => {
    const audio = audioRef.current;
    if (!audio || !src || duration <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    audio.currentTime = ratio * duration;
    setPosition(audio.currentTime);
  };

  const progress = duration > 0 ? Math.min(100, (position / duration) * 100) : 0;

  return (
    <div className="flex min-w-44 items-center gap-2">
      <button
        type="button"
        onClick={() => void toggle()}
        aria-label={playing ? t("Pause") : t("Play voice message")}
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary"
      >
        {playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
      </button>
      <div className="min-w-0 flex-1">
        <div
          role="slider"
          aria-label={t("Voice message progress")}
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          aria-valuenow={Math.round(position)}
          aria-disabled={!src}
          tabIndex={src ? 0 : -1}
          onClick={seek}
          onKeyDown={(e) => {
            const audio = audioRef.current;
            if (!audio || !src || duration <= 0) return;
            if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
              e.preventDefault();
              audio.currentTime = Math.min(
                duration,
                Math.max(0, audio.currentTime + (e.key === "ArrowRight" ? 5 : -5)),
              );
              setPosition(audio.currentTime);
            }
          }}
          className="h-1.5 w-full cursor-pointer rounded-full bg-primary/25"
        >
          <div className="h-full rounded-full bg-primary" style={{ width: `${progress}%` }} />
        </div>
        <div className="mt-1 text-xs opacity-80">
          {loadError
            ? loadError
            : `${formatVoiceSeconds(position)} / ${formatVoiceSeconds(duration)}`}
        </div>
      </div>
      {src && <audio ref={audioRef} src={src} preload="metadata" className="hidden" />}
    </div>
  );
}
