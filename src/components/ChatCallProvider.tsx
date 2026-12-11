import { useCallback, useEffect, useRef, useState } from "react";
import { Mic, MicOff, Phone, PhoneOff, Volume1, Volume2 } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useMe } from "@/lib/erp";
import {
  callDurationSeconds,
  callResultLabel,
  callScreenFor,
  formatCallDuration,
  isRingExpired,
  isTerminalCallStatus,
  otherPartyId,
  ringRemainingMs,
  shouldShowIncoming,
  type ChatCall,
} from "@/lib/chat-call";
import {
  acceptChatCall,
  cancelChatCall,
  createChatCall,
  declineChatCall,
  endChatCall,
  fetchChatCall,
  fetchIceServers,
  fetchMyLiveCall,
  fetchProfileName,
  missChatCall,
  notifyIncomingCallPush,
  toChatCall,
} from "@/lib/call-api";
import {
  CallEngine,
  micErrorLabel,
  openMicrophone,
  type CallConnectionState,
} from "@/lib/call-engine";
import { consumeOpenCall } from "@/lib/open-call";
import { OPEN_CALL_EVENT, START_CALL_EVENT, dispatchChatUnreadRefresh } from "@/lib/messenger";
import { avatarColorFor, initialsFor } from "./ChatList";

/**
 * Audio-call owner (Phase 2). Mounted once in the authenticated layout
 * (normal pages AND the owner fullscreen /boss) and always listening —
 * unlike the Messenger panel, which unmounts its UI when closed. It:
 *  - watches chat_calls over Realtime for incoming rings addressed to
 *    me and for state changes on my outgoing/live call;
 *  - picks up a live call on app open (push-tap cold start, reload);
 *  - owns the WebRTC engine, ringtone/vibration and the call screen.
 *
 * The DB row (migration 0082 RPCs) is the source of truth for call
 * state; signaling hangup messages are only a fast-path hint.
 */

interface ActiveCall {
  call: ChatCall;
  otherName: string;
}

export function ChatCallProvider() {
  const { data: me } = useMe();
  const myId = me?.id ?? null;

  const [active, setActive] = useState<ActiveCall | null>(null);
  const [muted, setMuted] = useState(false);
  const [connection, setConnection] = useState<CallConnectionState>("connecting");
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [speakerSupported, setSpeakerSupported] = useState(false);
  const [speakerOn, setSpeakerOn] = useState(false);
  const [starting, setStarting] = useState(false);

  const activeRef = useRef<ActiveCall | null>(null);
  activeRef.current = active;
  const engineRef = useRef<CallEngine | null>(null);
  const engineCallIdRef = useRef<string | null>(null);
  const offerSentForRef = useRef<string | null>(null);
  const dismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const myIdRef = useRef<string | null>(null);
  myIdRef.current = myId;

  const screen = active && myId ? callScreenFor(active.call, myId) : null;

  // ---------------------------------------------------------- helpers
  const closeEngine = useCallback(() => {
    engineRef.current?.close();
    engineRef.current = null;
    engineCallIdRef.current = null;
    offerSentForRef.current = null;
  }, []);

  const dismissSoon = useCallback((ms: number) => {
    if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current);
    dismissTimerRef.current = setTimeout(() => {
      setActive(null);
      setError(null);
      setMuted(false);
      setConnection("connecting");
    }, ms);
  }, []);

  /** Show a finished call briefly, then clear. Engine stops now. */
  const finishWith = useCallback(
    (call: ChatCall, otherName?: string) => {
      closeEngine();
      setActive((current) => ({
        call,
        otherName: otherName ?? current?.otherName ?? "অডিও কল",
      }));
      dispatchChatUnreadRefresh();
      dismissSoon(call.status === "ended" ? 2_500 : 4_000);
    },
    [closeEngine, dismissSoon],
  );

  const ensureEngine = useCallback(
    async (call: ChatCall): Promise<CallEngine | null> => {
      const meId = myIdRef.current;
      if (!meId) return null;
      if (engineRef.current && engineCallIdRef.current === call.id) return engineRef.current;
      closeEngine();
      const otherId = otherPartyId(call, meId);
      if (!otherId) return null;
      const iceServers = await fetchIceServers(call.id);
      // A newer call may have taken over while ICE config loaded.
      if (activeRef.current && activeRef.current.call.id !== call.id) return null;
      const engine = new CallEngine({
        callId: call.id,
        myId: meId,
        otherUserId: otherId,
        isCaller: call.caller_id === meId,
        iceServers,
        events: {
          onRemoteStream: (stream) => {
            const el = audioRef.current;
            if (!el) return;
            if (el.srcObject !== stream) el.srcObject = stream;
            void el.play().then(
              () => setAudioBlocked(false),
              () => setAudioBlocked(true),
            );
          },
          onConnectionState: (state) => {
            if (state !== "closed") setConnection(state);
          },
          onHangupSignal: () => {
            // Fast path only: re-read the authoritative row.
            void fetchChatCall(call.id)
              .then((fresh) => {
                if (fresh && isTerminalCallStatus(fresh.status)) finishWith(fresh);
              })
              .catch(() => {});
          },
        },
      });
      engineRef.current = engine;
      engineCallIdRef.current = call.id;
      await engine.joinSignaling().catch((e: unknown) => {
        console.warn("[chat-call] signaling join failed:", e instanceof Error ? e.message : e);
      });
      return engine;
    },
    [closeEngine, finishWith],
  );

  /**
   * Adopt a live (ringing/accepted) call as the on-screen call:
   * resolve the other name, join signaling, and prepare media for the
   * side that needs the mic already (caller while ringing, either side
   * when resuming an accepted call).
   */
  const adoptCall = useCallback(
    async (call: ChatCall, otherNameHint?: string) => {
      const meId = myIdRef.current;
      if (!meId) return;
      if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current);
      setError(null);
      setMuted(false);
      setConnection("connecting");
      setActive({ call, otherName: otherNameHint ?? "অডিও কল" });
      const otherId = otherPartyId(call, meId);
      if (otherId && !otherNameHint) {
        void fetchProfileName(otherId)
          .then((name) => {
            if (!name) return;
            setActive((current) =>
              current && current.call.id === call.id ? { ...current, otherName: name } : current,
            );
          })
          .catch(() => {});
      }
      const engine = await ensureEngine(call);
      if (!engine) return;
      const iAmCaller = call.caller_id === meId;
      if (call.status === "accepted" || (call.status === "ringing" && iAmCaller)) {
        try {
          await engine.prepareMedia();
        } catch (e) {
          setError(micErrorLabel(e));
          if (call.status === "ringing" && iAmCaller) {
            // No mic: do not leave the other phone ringing.
            const cancelled = await cancelChatCall(call.id).catch(() => null);
            if (cancelled) finishWith(cancelled, otherNameHint);
          }
          return;
        }
        if (call.status === "accepted") {
          engine.announceReady();
          if (iAmCaller && offerSentForRef.current !== call.id) {
            offerSentForRef.current = call.id;
            await engine.sendOffer().catch(() => {});
          }
        }
      }
    },
    [ensureEngine, finishWith],
  );

  /** Apply a fresh row for the on-screen call (realtime / RPC result). */
  const applyCallUpdate = useCallback(
    (call: ChatCall) => {
      const meId = myIdRef.current;
      const current = activeRef.current;
      if (!meId || !current || current.call.id !== call.id) return;
      if (isTerminalCallStatus(call.status)) {
        finishWith(call);
        return;
      }
      setActive({ ...current, call });
      if (call.status === "accepted" && call.caller_id === meId) {
        // Callee answered: send the offer (once).
        if (offerSentForRef.current !== call.id) {
          offerSentForRef.current = call.id;
          void ensureEngine(call)
            .then((engine) => engine?.sendOffer())
            .catch((e: unknown) => setError(micErrorLabel(e)));
        }
      }
    },
    [ensureEngine, finishWith],
  );

  // ------------------------------------------------------- start call
  useEffect(() => {
    if (!myId) return;
    const onStart = (e: Event) => {
      const detail = (e as CustomEvent<{ conversationId: string; otherName: string }>).detail;
      if (!detail?.conversationId) return;
      const current = activeRef.current;
      if (current && !isTerminalCallStatus(current.call.status)) return;
      void (async () => {
        setStarting(true);
        setError(null);
        try {
          // Mic first: never ring the other phone if I cannot talk.
          const probe = await openMicrophone();
          probe.getTracks().forEach((t) => t.stop());
        } catch (err) {
          setActive({
            call: {
              id: "mic-error",
              conversation_id: detail.conversationId,
              caller_id: myId,
              callee_id: "",
              status: "cancelled",
              started_at: new Date().toISOString(),
              answered_at: null,
              ended_at: new Date().toISOString(),
              created_at: new Date().toISOString(),
            },
            otherName: detail.otherName || "অডিও কল",
          });
          setError(micErrorLabel(err));
          dismissSoon(6_000);
          setStarting(false);
          return;
        }
        try {
          const call = await createChatCall(detail.conversationId);
          if (isTerminalCallStatus(call.status)) {
            // Busy (or already finished): honest result screen.
            finishWith(call, detail.otherName);
          } else {
            await adoptCall(call, detail.otherName);
            // Only the caller rings the other phone; on glare the
            // other side already sent their push.
            if (call.caller_id === myId && call.status === "ringing") {
              notifyIncomingCallPush(call.id);
            }
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : "কল করা যায়নি — আবার চেষ্টা করুন");
          dismissSoon(4_000);
        } finally {
          setStarting(false);
        }
      })();
    };
    window.addEventListener(START_CALL_EVENT, onStart);
    return () => window.removeEventListener(START_CALL_EVENT, onStart);
  }, [myId, adoptCall, dismissSoon, finishWith]);

  // ------------------------------------------- incoming / state sync
  useEffect(() => {
    if (!myId) return;
    const handleRow = (row: Record<string, unknown>) => {
      const call = toChatCall(row as unknown as Parameters<typeof toChatCall>[0]);
      const current = activeRef.current;
      if (current && current.call.id === call.id) {
        applyCallUpdate(call);
        return;
      }
      if (shouldShowIncoming(call, myId, current?.call.id ?? null)) {
        void adoptCall(call);
      }
    };
    const channel = supabase.channel(`chat-calls-${myId}`);
    channel.on(
      "postgres_changes",
      { event: "*", schema: "public", table: "chat_calls", filter: `callee_id=eq.${myId}` },
      (payload) => handleRow(payload.new as Record<string, unknown>),
    );
    channel.on(
      "postgres_changes",
      { event: "*", schema: "public", table: "chat_calls", filter: `caller_id=eq.${myId}` },
      (payload) => handleRow(payload.new as Record<string, unknown>),
    );
    channel.subscribe((status, err) => {
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        console.warn(`[chat-call] chat-calls-${myId} ${status}`, err);
      }
    });
    return () => {
      void supabase.removeChannel(channel);
    };
  }, [myId, adoptCall, applyCallUpdate]);

  // ------------------------------ app open: queued tap + live call
  const handleQueuedCall = useCallback(async () => {
    const meId = myIdRef.current;
    if (!meId) return;
    const queued = consumeOpenCall();
    if (!queued) return;
    try {
      const call = await fetchChatCall(queued.callId);
      if (!call) return;
      if (queued.action === "decline" && call.status === "ringing" && call.callee_id === meId) {
        // বাতিল notification action: the app opened to decline for me
        // (a service worker cannot call the API with my auth).
        const declined = await declineChatCall(call.id).catch(() => null);
        if (declined) {
          const name = await fetchProfileName(call.caller_id).catch(() => null);
          finishWith(declined, name ?? undefined);
        }
        return;
      }
      if (isTerminalCallStatus(call.status)) {
        // Tapped too late: show what happened instead of a dead end.
        const otherId = otherPartyId(call, meId);
        const name = otherId ? await fetchProfileName(otherId).catch(() => null) : null;
        finishWith(call, name ?? undefined);
        return;
      }
      if (call.status === "ringing" && isRingExpired(call)) {
        const missed = await missChatCall(call.id).catch(() => null);
        if (missed) finishWith(missed);
        return;
      }
      await adoptCall(call);
    } catch (e) {
      console.warn("[chat-call] queued call open failed:", e instanceof Error ? e.message : e);
    }
  }, [adoptCall, finishWith]);

  useEffect(() => {
    if (!myId) return;
    let cancelled = false;
    void (async () => {
      await handleQueuedCall();
      if (cancelled || activeRef.current) return;
      try {
        const live = await fetchMyLiveCall(myId);
        if (cancelled || !live || activeRef.current) return;
        if (live.status === "ringing" && isRingExpired(live)) {
          // Ring died while the app was closed: close it out quietly.
          await missChatCall(live.id).catch(() => {});
          return;
        }
        await adoptCall(live);
      } catch {
        // No live call / migration not applied yet: stay quiet.
      }
    })();
    const onOpenCall = () => void handleQueuedCall();
    window.addEventListener(OPEN_CALL_EVENT, onOpenCall);
    return () => {
      cancelled = true;
      window.removeEventListener(OPEN_CALL_EVENT, onOpenCall);
    };
  }, [myId, adoptCall, handleQueuedCall]);

  // ------------------------------------------------------ ring expiry
  useEffect(() => {
    if (!active || active.call.status !== "ringing") return;
    const call = active.call;
    const timer = setTimeout(
      () => {
        void missChatCall(call.id)
          .then((fresh) => {
            if (isTerminalCallStatus(fresh.status)) finishWith(fresh);
          })
          .catch(() => {});
      },
      Math.max(0, ringRemainingMs(call)) + 250,
    );
    return () => clearTimeout(timer);
  }, [active, finishWith]);

  // ------------------------------------------------------------ ticker
  useEffect(() => {
    if (!active || isTerminalCallStatus(active.call.status)) return;
    const id = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(id);
  }, [active]);

  // ------------------------------------------- ringtone + vibration
  useEffect(() => {
    if (!active || screen !== "incoming") return;
    let ctx: AudioContext | null = null;
    let beepTimer: ReturnType<typeof setInterval> | null = null;
    const beep = () => {
      try {
        ctx ??= new AudioContext();
        void ctx.resume().catch(() => {});
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = 880;
        gain.gain.setValueAtTime(0.0001, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.12, ctx.currentTime + 0.05);
        gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.9);
        osc.connect(gain).connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + 0.95);
      } catch {
        // Autoplay policy may silence the tone until a tap; the push
        // notification sound + vibration still alert the user.
      }
      try {
        navigator.vibrate?.([400, 200, 400]);
      } catch {
        // Vibration is best-effort.
      }
    };
    beep();
    beepTimer = setInterval(beep, 2_000);
    return () => {
      if (beepTimer) clearInterval(beepTimer);
      try {
        navigator.vibrate?.(0);
      } catch {
        // ignore
      }
      void ctx?.close().catch(() => {});
    };
  }, [active, screen]);

  // Speaker toggle only where setSinkId exists.
  useEffect(() => {
    const el = audioRef.current as (HTMLAudioElement & { setSinkId?: unknown }) | null;
    setSpeakerSupported(typeof el?.setSinkId === "function");
  }, [active]);

  // ------------------------------------------------------------ actions
  const answer = useCallback(async () => {
    const current = activeRef.current;
    if (!current) return;
    setError(null);
    const engine = await ensureEngine(current.call);
    try {
      // Mic BEFORE accepting: if it fails I stay on the incoming
      // screen with guidance instead of answering into silence.
      await engine?.prepareMedia();
    } catch (e) {
      setError(micErrorLabel(e));
      return;
    }
    try {
      const accepted = await acceptChatCall(current.call.id);
      if (isTerminalCallStatus(accepted.status)) {
        finishWith(accepted);
        return;
      }
      setActive({ ...current, call: accepted });
      engine?.announceReady();
    } catch (e) {
      setError(e instanceof Error ? e.message : "কল ধরা যায়নি — আবার চেষ্টা করুন");
    }
  }, [ensureEngine, finishWith]);

  const hangUp = useCallback(async () => {
    const current = activeRef.current;
    const meId = myIdRef.current;
    if (!current || !meId) return;
    const { call } = current;
    engineRef.current?.signalHangup();
    try {
      const fresh =
        call.status === "ringing"
          ? call.caller_id === meId
            ? await cancelChatCall(call.id)
            : await declineChatCall(call.id)
          : await endChatCall(call.id);
      finishWith(fresh);
    } catch {
      // Server unreachable: still leave the call screen locally; the
      // row expires server-side and the peer sees the disconnect.
      closeEngine();
      setActive(null);
    }
  }, [closeEngine, finishWith]);

  const toggleMute = useCallback(() => {
    setMuted((m) => {
      engineRef.current?.setMuted(!m);
      return !m;
    });
  }, []);

  const toggleSpeaker = useCallback(async () => {
    const el = audioRef.current as
      (HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> }) | null;
    if (!el?.setSinkId) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const outputs = devices.filter((d) => d.kind === "audiooutput");
      const speaker =
        outputs.find((d) => /speaker/i.test(d.label)) ??
        outputs.find((d) => d.deviceId !== "default");
      const target = speakerOn ? "default" : (speaker?.deviceId ?? "default");
      await el.setSinkId(target);
      setSpeakerOn(!speakerOn);
    } catch {
      // Keep current output; speaker routing is best-effort.
    }
  }, [speakerOn]);

  if (!myId) return null;
  if (!active && !starting && !error) return null;

  const call = active?.call;
  const otherName = active?.otherName ?? "অডিও কল";
  const duration = call ? callDurationSeconds(call, nowMs) : null;
  const statusLine = !call
    ? "কল করা হচ্ছে…"
    : screen === "outgoing"
      ? "কল করা হচ্ছে… রিং হচ্ছে"
      : screen === "incoming"
        ? "অডিও কল আসছে…"
        : screen === "in-call"
          ? connection === "connected"
            ? formatCallDuration(duration ?? 0)
            : connection === "reconnecting"
              ? "আবার সংযোগ হচ্ছে…"
              : connection === "failed"
                ? "সংযোগ হচ্ছে না — নেটওয়ার্ক দেখুন"
                : "সংযোগ হচ্ছে…"
          : callResultLabel(call, myId);

  return (
    <div
      className="fixed inset-0 z-[70] flex flex-col items-center justify-between bg-[#063f3d] px-6 pt-[max(3rem,env(safe-area-inset-top))] pb-[max(2.5rem,env(safe-area-inset-bottom))] text-white print:hidden"
      role="dialog"
      aria-label="অডিও কল"
    >
      {/* Remote voice. autoPlay + the answer tap satisfy autoplay rules. */}
      <audio ref={audioRef} autoPlay playsInline className="hidden" />

      <div className="flex flex-col items-center gap-4 text-center">
        <span
          aria-hidden
          className={`flex h-28 w-28 items-center justify-center rounded-full text-4xl font-bold text-white ${avatarColorFor(otherName)} ${screen === "incoming" ? "animate-pulse" : ""}`}
        >
          {initialsFor(otherName)}
        </span>
        <div>
          <div className="text-2xl font-bold break-words">{otherName}</div>
          <div className="mt-1 text-base text-white/80" aria-live="polite">
            {statusLine}
          </div>
        </div>
        {error && (
          <p className="max-w-sm rounded-xl bg-white/10 px-4 py-3 text-sm leading-relaxed">
            {error}
          </p>
        )}
        {audioBlocked && screen === "in-call" && (
          <button
            type="button"
            onClick={() => {
              void audioRef.current
                ?.play()
                .then(() => setAudioBlocked(false))
                .catch(() => {});
            }}
            className="rounded-full bg-white px-5 py-2.5 text-sm font-bold text-[#063f3d]"
          >
            শব্দ চালু করতে ট্যাপ করুন
          </button>
        )}
      </div>

      <div className="flex items-end justify-center gap-8">
        {screen === "incoming" && (
          <>
            <CallButton
              label="বাতিল"
              className="bg-red-600"
              onClick={() => void hangUp()}
              icon={<PhoneOff className="h-8 w-8" />}
            />
            <CallButton
              label="উত্তর দিন"
              className="animate-bounce bg-emerald-500"
              onClick={() => void answer()}
              icon={<Phone className="h-8 w-8" />}
            />
          </>
        )}
        {screen === "outgoing" && (
          <CallButton
            label="কল বাতিল"
            className="bg-red-600"
            onClick={() => void hangUp()}
            icon={<PhoneOff className="h-8 w-8" />}
          />
        )}
        {screen === "in-call" && (
          <>
            <CallButton
              label={muted ? "শব্দ চালু" : "নীরব"}
              className={muted ? "bg-white text-[#063f3d]" : "bg-white/20"}
              onClick={toggleMute}
              icon={muted ? <MicOff className="h-7 w-7" /> : <Mic className="h-7 w-7" />}
              small
            />
            <CallButton
              label="কল শেষ"
              className="bg-red-600"
              onClick={() => void hangUp()}
              icon={<PhoneOff className="h-8 w-8" />}
            />
            {speakerSupported && (
              <CallButton
                label={speakerOn ? "স্পিকার বন্ধ" : "স্পিকার"}
                className={speakerOn ? "bg-white text-[#063f3d]" : "bg-white/20"}
                onClick={() => void toggleSpeaker()}
                icon={speakerOn ? <Volume2 className="h-7 w-7" /> : <Volume1 className="h-7 w-7" />}
                small
              />
            )}
          </>
        )}
        {screen === "finished" && (
          <button
            type="button"
            onClick={() => {
              if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current);
              setActive(null);
              setError(null);
            }}
            className="rounded-full bg-white px-8 py-3 text-base font-bold text-[#063f3d]"
          >
            বন্ধ করুন
          </button>
        )}
      </div>
    </div>
  );
}

function CallButton({
  label,
  className,
  onClick,
  icon,
  small,
}: {
  label: string;
  className: string;
  onClick: () => void;
  icon: React.ReactNode;
  small?: boolean;
}) {
  return (
    <span className="flex flex-col items-center gap-2">
      <button
        type="button"
        onClick={onClick}
        aria-label={label}
        className={`flex ${small ? "h-14 w-14" : "h-[72px] w-[72px]"} items-center justify-center rounded-full shadow-lg transition-transform active:scale-95 ${className}`}
      >
        {icon}
      </button>
      <span className="text-sm font-semibold">{label}</span>
    </span>
  );
}
