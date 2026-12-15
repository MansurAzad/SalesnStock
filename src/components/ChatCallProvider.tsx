import { useCallback, useEffect, useRef, useState } from "react";
import {
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  SwitchCamera,
  Video,
  VideoOff,
  Volume1,
  Volume2,
} from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useMe } from "@/lib/erp";
import {
  callDurationSeconds,
  callKindLabelBn,
  incomingCallLabelBn,
  callResultLabel,
  callScreenFor,
  formatCallDuration,
  isRingExpired,
  isStaleAcceptedCall,
  isTerminalCallStatus,
  otherPartyId,
  ringRemainingMs,
  shouldShowIncoming,
  TURN_MISSING_LABEL_BN,
  type ChatCall,
  type ChatCallKind,
} from "@/lib/chat-call";
import {
  acceptChatCall,
  cancelChatCall,
  createChatCall,
  declineChatCall,
  endChatCall,
  fetchChatCall,
  fetchIceServersWithStatus,
  fetchMyLiveCall,
  fetchProfileName,
  fetchProfileSummary,
  missChatCall,
  notifyIncomingCallPush,
  toChatCall,
} from "@/lib/call-api";
import {
  CallEngine,
  cameraErrorLabel,
  micErrorLabel,
  openMicrophone,
  type CallConnectionState,
} from "@/lib/call-engine";
import { consumeOpenCall } from "@/lib/open-call";
import { OPEN_CALL_EVENT, START_CALL_EVENT, dispatchChatUnreadRefresh } from "@/lib/messenger";
import { UserAvatar } from "./UserAvatar";
import { CallRecorder, uploadCallRecording } from "@/lib/call-recording";
import { installRingtoneUnlock, startRing } from "@/lib/ringtone";

/**
 * Audio/video-call owner (Phase 2 + 0098). Mounted once in the authenticated layout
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
  otherAvatarUrl: string | null;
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
  /** No TURN relay configured: warn on screen (mobile data will fail). */
  const [turnMissing, setTurnMissing] = useState(false);
  const [speakerSupported, setSpeakerSupported] = useState(false);
  const [speakerOn, setSpeakerOn] = useState(false);
  const [starting, setStarting] = useState(false);
  /** Accepted call adopted on resume: mic stays OFF until this tap (H4). */
  const [needsResumeTap, setNeedsResumeTap] = useState<string | null>(null);
  /** Actual recorder state for the banner (M6), not a static claim. */
  const [recordingState, setRecordingState] = useState<"recording" | "not-recording" | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  // Video (0098): my camera, peer camera, PiP swap, preview streams.
  const [cameraOn, setCameraOn] = useState(false);
  const [cameraFacing, setCameraFacing] = useState<"user" | "environment">("user");
  const [remoteVideoOn, setRemoteVideoOn] = useState(false);
  const [swapped, setSwapped] = useState(false);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteVideoStream, setRemoteVideoStream] = useState<MediaStream | null>(null);

  const activeRef = useRef<ActiveCall | null>(null);
  activeRef.current = active;
  const engineRef = useRef<CallEngine | null>(null);
  const engineCallIdRef = useRef<string | null>(null);
  const offerSentForRef = useRef<string | null>(null);
  const dismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const mainVideoRef = useRef<HTMLVideoElement | null>(null);
  const pipVideoRef = useRef<HTMLVideoElement | null>(null);
  const cameraBusyRef = useRef(false);
  const myIdRef = useRef<string | null>(null);
  myIdRef.current = myId;
  // Call recording (0085): one recorder per connected call, started
  // on connect, finalized (stop -> upload) when the engine closes.
  const recorderRef = useRef<{ callId: string; recorder: CallRecorder } | null>(null);
  const recordingAttemptedForRef = useRef<string | null>(null);
  const connectionRef = useRef<CallConnectionState>("connecting");
  const mutedRef = useRef(false);
  const startingRef = useRef(false);
  const actionBusyRef = useRef(false);
  const ensureEnginePromiseRef = useRef<{
    callId: string;
    promise: Promise<CallEngine | null>;
  } | null>(null);
  const terminalHandledForRef = useRef<string | null>(null);

  const screen = active && myId ? callScreenFor(active.call, myId) : null;

  // ---------------------------------------------------------- helpers
  /**
   * Stop the recording for a call that is ending and upload it in
   * the background. Called BEFORE the engine stops the mic/remote
   * tracks. Upload failure (after one retry inside
   * uploadCallRecording) toasts in Bangla — never silent loss, and
   * never blocks leaving the call screen.
   */
  const finalizeRecording = useCallback((callId: string | null) => {
    const current = recorderRef.current;
    if (!current || (callId && current.callId !== callId)) return;
    recorderRef.current = null;
    setRecordingState(null);
    const meId = myIdRef.current;
    void current.recorder
      .stop()
      .then(async (finished) => {
        if (!finished || !meId) return;
        if (finished.truncated) {
          toast.info("কল অনেক লম্বা হওয়ায় রেকর্ডিংয়ের প্রথম অংশটুকু সেভ করা হচ্ছে।");
        }
        await uploadCallRecording(current.callId, meId, finished);
      })
      .catch(() => {
        toast.error("কল রেকর্ডিং আপলোড করা যায়নি — ইন্টারনেট দেখে অ্যাডমিনকে জানান।");
      });
  }, []);

  const closeEngine = useCallback(() => {
    setRemoteVideoOn(false);
    setRemoteVideoStream(null);
    setSwapped(false);
    finalizeRecording(engineCallIdRef.current);
    engineRef.current?.close();
    engineRef.current = null;
    engineCallIdRef.current = null;
    offerSentForRef.current = null;
  }, [finalizeRecording]);

  /**
   * Start recording once the call is CONNECTED and both streams
   * exist. Called from the connection-state and remote-stream
   * events; whichever arrives second triggers the start. Unsupported
   * browsers simply never record on this side — the call is
   * unaffected and the other side still records.
   */
  const startRecordingIfReady = useCallback((callId: string) => {
    if (connectionRef.current !== "connected") return;
    if (recorderRef.current?.callId === callId) return;
    if (recordingAttemptedForRef.current === callId) return;
    const engine = engineRef.current;
    if (!engine || engineCallIdRef.current !== callId) return;
    const local = engine.getLocalStream();
    const remote = engine.getRemoteStream();
    if (!local || remote.getAudioTracks().length === 0) return;
    recordingAttemptedForRef.current = callId;
    const recorder = new CallRecorder(
      () => {
        toast.info("কল অনেক লম্বা হওয়ায় রেকর্ডিং এখানেই থামানো হয়েছে, কল চলবে।");
      },
      () => setRecordingState("not-recording"),
    );
    if (recorder.start(local, remote, mutedRef.current) && recorder.recording) {
      recorderRef.current = { callId, recorder };
      setRecordingState("recording");
    } else {
      // Unsupported/failed on THIS phone: the banner must not claim
      // recording that is not happening here (M6).
      setRecordingState("not-recording");
    }
  }, []);

  const dismissSoon = useCallback((ms: number) => {
    if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current);
    dismissTimerRef.current = setTimeout(() => {
      setActive(null);
      setNeedsResumeTap(null);
      setRecordingState(null);
      setError(null);
      setMuted(false);
      mutedRef.current = false;
      connectionRef.current = "connecting";
      setConnection("connecting");
    }, ms);
  }, []);

  /** Show a finished call briefly, then clear. Engine stops now. */
  const finishWith = useCallback(
    (call: ChatCall, otherName?: string, otherAvatarUrl?: string | null) => {
      closeEngine();
      setNeedsResumeTap(null);
      setRecordingState(null);
      setActive((current) => ({
        call,
        otherName: otherName ?? current?.otherName ?? callKindLabelBn(call.kind),
        otherAvatarUrl: otherAvatarUrl ?? current?.otherAvatarUrl ?? null,
      }));
      dispatchChatUnreadRefresh();
      dismissSoon(call.status === "ended" ? 2_500 : 4_000);
    },
    [closeEngine, dismissSoon],
  );

  /**
   * Terminal ICE failure (M6): restarts exhausted, media is dead.
   * End the call (DB + screen) instead of leaving a zombie in-call
   * screen with a live mic and no audio.
   */
  const handleTerminalFailure = useCallback(
    (callId: string) => {
      if (terminalHandledForRef.current === callId) return;
      const current = activeRef.current;
      if (!current || current.call.id !== callId) return;
      if (isTerminalCallStatus(current.call.status)) return;
      terminalHandledForRef.current = callId;
      setError("সংযোগ বিচ্ছিন্ন হয়ে গেছে — নেটওয়ার্ক দেখে আবার কল করুন।");
      void endChatCall(callId)
        .then((fresh) => finishWith(fresh))
        .catch(() => {
          finishWith({ ...current.call, status: "ended", ended_at: new Date().toISOString() });
        });
    },
    [finishWith],
  );

  const ensureEngine = useCallback(
    async (call: ChatCall): Promise<CallEngine | null> => {
      // In-flight guard (M5): concurrent ensure for the same call
      // shares one engine instead of leaking a second channel/mic.
      const inFlight = ensureEnginePromiseRef.current;
      if (inFlight && inFlight.callId === call.id) return inFlight.promise;
      const promise = ensureEngineOnce(call).finally(() => {
        if (ensureEnginePromiseRef.current?.promise === promise) {
          ensureEnginePromiseRef.current = null;
        }
      });
      ensureEnginePromiseRef.current = { callId: call.id, promise };
      return promise;
    },
    // ensureEngineOnce is recreated each render; it reads refs only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const ensureEngineOnce = useCallback(
    async (call: ChatCall): Promise<CallEngine | null> => {
      const meId = myIdRef.current;
      if (!meId) return null;
      if (engineRef.current && engineCallIdRef.current === call.id) return engineRef.current;
      closeEngine();
      const otherId = otherPartyId(call, meId);
      if (!otherId) return null;
      const { iceServers, turnConfigured } = await fetchIceServersWithStatus(call.id);
      setTurnMissing(!turnConfigured);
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
            startRecordingIfReady(call.id);
          },
          onRemoteVideoStream: (stream, hasVideo) => {
            setRemoteVideoStream(stream);
            setRemoteVideoOn(hasVideo);
            if (!hasVideo) setSwapped(false);
          },
          onLocalStream: (stream) => setLocalStream(stream),
          onCameraState: (on) => {
            setCameraOn(on);
            if (!on) setSwapped(false);
          },
          onCameraError: (e) => {
            // Camera denied/missing: call continues audio-only.
            toast.error(cameraErrorLabel(e));
          },
          onConnectionState: (state) => {
            if (state !== "closed") {
              connectionRef.current = state;
              setConnection(state);
              if (state === "connected") startRecordingIfReady(call.id);
              if (state === "failed") handleTerminalFailure(call.id);
            }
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
    [closeEngine, finishWith, handleTerminalFailure, startRecordingIfReady],
  );

  /**
   * Adopt a live (ringing/accepted) call as the on-screen call:
   * resolve the other name, join signaling, and prepare media for the
   * side that needs the mic already (caller while ringing, either side
   * when resuming an accepted call).
   */
  const adoptCall = useCallback(
    async (
      call: ChatCall,
      otherNameHint?: string,
      otherAvatarHint?: string | null,
      opts?: { resume?: boolean },
    ): Promise<boolean> => {
      const meId = myIdRef.current;
      if (!meId) return false;
      // Busy guard (H4): never hijack a different live call already
      // on screen (queued tap / app-open pickup racing a real call).
      const current = activeRef.current;
      if (current && current.call.id !== call.id && !isTerminalCallStatus(current.call.status)) {
        return false;
      }
      // Stale accepted row (H4): a stuck 'accepted' from hours ago
      // is closed out quietly, never resumed onto the screen.
      if (opts?.resume && isStaleAcceptedCall(call)) {
        await endChatCall(call.id).catch(() => null);
        return false;
      }
      const resumeAccepted = opts?.resume === true && call.status === "accepted";
      if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current);
      setError(null);
      setTurnMissing(false);
      setMuted(false);
      mutedRef.current = false;
      connectionRef.current = "connecting";
      setConnection("connecting");
      setActive({
        call,
        otherName: otherNameHint ?? callKindLabelBn(call.kind),
        otherAvatarUrl: otherAvatarHint ?? null,
      });
      const otherId = otherPartyId(call, meId);
      if (otherId && (!otherNameHint || otherAvatarHint === undefined)) {
        void fetchProfileSummary(otherId)
          .then((summary) => {
            setActive((current) =>
              current && current.call.id === call.id
                ? {
                    ...current,
                    otherName: otherNameHint ?? summary.name ?? current.otherName,
                    otherAvatarUrl: otherAvatarHint ?? summary.avatarUrl,
                  }
                : current,
            );
          })
          .catch(() => {});
      }
      const engine = await ensureEngine(call);
      if (!engine) return false;
      const iAmCaller = call.caller_id === meId;
      if (resumeAccepted) {
        // No mic without a tap on resume (H4): signaling is joined
        // so hangup/peer state still arrives, but the microphone
        // opens only from the explicit "return to call" tap — an
        // app open/reload must never silently go live.
        setNeedsResumeTap(call.id);
        return true;
      }
      setNeedsResumeTap(null);
      if (call.status === "accepted" || (call.status === "ringing" && iAmCaller)) {
        try {
          // Caller ringing on a video call: camera opens now so the
          // local preview shows while it rings (fallback = audio).
          await engine.prepareMedia({ video: call.kind === "video" });
        } catch (e) {
          setError(micErrorLabel(e));
          if (call.status === "ringing" && iAmCaller) {
            // No mic: do not leave the other phone ringing.
            const cancelled = await cancelChatCall(call.id).catch(() => null);
            if (cancelled) finishWith(cancelled, otherNameHint);
          }
          return false;
        }
        if (call.status === "accepted") {
          engine.announceReady();
          if (iAmCaller && offerSentForRef.current !== call.id) {
            offerSentForRef.current = call.id;
            await engine.sendOffer().catch(() => {});
          }
        }
      }
      return true;
    },
    [ensureEngine, finishWith],
  );

  /** The explicit resume tap: only now may the mic open (H4). */
  const resumeCall = useCallback(async () => {
    const current = activeRef.current;
    const meId = myIdRef.current;
    if (!current || !meId || needsResumeTap !== current.call.id) return;
    if (actionBusyRef.current) return;
    actionBusyRef.current = true;
    setActionBusy(true);
    try {
      const engine = await ensureEngine(current.call);
      if (!engine) return;
      await engine.prepareMedia({ video: current.call.kind === "video" });
      setNeedsResumeTap(null);
      engine.announceReady();
      if (current.call.caller_id === meId && offerSentForRef.current !== current.call.id) {
        offerSentForRef.current = current.call.id;
        await engine.sendOffer().catch(() => {});
      }
    } catch (e) {
      setError(micErrorLabel(e));
    } finally {
      actionBusyRef.current = false;
      setActionBusy(false);
    }
  }, [ensureEngine, needsResumeTap]);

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
      const detail = (
        e as CustomEvent<{
          conversationId: string;
          otherName: string;
          otherAvatarUrl?: string | null;
          kind?: ChatCallKind;
        }>
      ).detail;
      const kind: ChatCallKind = detail?.kind === "video" ? "video" : "audio";
      if (!detail?.conversationId) return;
      const current = activeRef.current;
      if (current && !isTerminalCallStatus(current.call.status)) return;
      // Busy guard: a double-tap / duplicate event while the mic
      // probe or create RPC is in flight must not start two calls.
      if (startingRef.current) return;
      startingRef.current = true;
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
              kind,
              started_at: new Date().toISOString(),
              answered_at: null,
              ended_at: new Date().toISOString(),
              created_at: new Date().toISOString(),
            },
            otherName: detail.otherName || callKindLabelBn(kind),
            otherAvatarUrl: detail.otherAvatarUrl ?? null,
          });
          setError(micErrorLabel(err));
          dismissSoon(6_000);
          setStarting(false);
          startingRef.current = false;
          return;
        }
        try {
          const call = await createChatCall(detail.conversationId, kind);
          if (isTerminalCallStatus(call.status)) {
            // Busy (or already finished): honest result screen.
            finishWith(call, detail.otherName, detail.otherAvatarUrl ?? null);
          } else {
            await adoptCall(call, detail.otherName, detail.otherAvatarUrl ?? null);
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
          startingRef.current = false;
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
    // Realtime socket dies silently on mobile-data/background
    // transitions: on error/timeout/close, tear down and rejoin with
    // backoff instead of never receiving another incoming ring.
    // The polling fallback below covers the gap while rejoining.
    let cancelled = false;
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let channel: ReturnType<typeof supabase.channel> | null = null;
    const join = () => {
      if (cancelled) return;
      channel = supabase.channel(`chat-calls-${myId}`);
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
        if (cancelled) return;
        if (status === "SUBSCRIBED") {
          attempt = 0;
          return;
        }
        if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
          console.warn(`[chat-call] chat-calls-${myId} ${status} — rejoining`, err);
          const dead = channel;
          channel = null;
          if (dead) void supabase.removeChannel(dead);
          attempt += 1;
          retryTimer = setTimeout(join, Math.min(30_000, 1_000 * 2 ** attempt));
        }
      });
    };
    join();
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (channel) void supabase.removeChannel(channel);
    };
  }, [myId, adoptCall, applyCallUpdate]);

  // Polling fallback for the receive path: if Realtime/push missed
  // (mobile data, backgrounded PWA, socket drop), a ringing call
  // addressed to me still surfaces within seconds while the app is
  // open, and the on-screen call's state stays in sync. Also runs
  // immediately when connectivity returns or the app is foregrounded.
  useEffect(() => {
    if (!myId) return;
    let cancelled = false;
    let inFlight = false;
    const check = async () => {
      if (cancelled || inFlight || !navigator.onLine) return;
      inFlight = true;
      try {
        const current = activeRef.current;
        if (current && !isTerminalCallStatus(current.call.status)) {
          const fresh = await fetchChatCall(current.call.id).catch(() => null);
          if (
            fresh &&
            activeRef.current?.call.id === fresh.id &&
            (fresh.status !== current.call.status || fresh.answered_at !== current.call.answered_at)
          ) {
            applyCallUpdate(fresh);
          }
          return;
        }
        if (current) return; // terminal result screen: leave it
        const live = await fetchMyLiveCall(myId).catch(() => null);
        if (cancelled || !live || activeRef.current) return;
        if (live.status === "ringing" && live.callee_id === myId) {
          if (isRingExpired(live)) {
            await missChatCall(live.id).catch(() => {});
          } else {
            await adoptCall(live);
          }
        }
      } finally {
        inFlight = false;
      }
    };
    const id = setInterval(() => void check(), 4_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") void check();
    };
    const onOnline = () => void check();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    window.addEventListener("focus", onOnline);
    return () => {
      cancelled = true;
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("focus", onOnline);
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
      // Busy guard: a queued tap for another call must not replace
      // the live call on screen. A decline is still honoured
      // server-side below, just without taking over the screen.
      const busyWithOther =
        activeRef.current !== null &&
        activeRef.current.call.id !== call.id &&
        !isTerminalCallStatus(activeRef.current.call.status);
      if (busyWithOther && queued.action !== "decline") return;
      if (queued.action === "decline") {
        // বাতিল notification action: the app opened to decline for me
        // (a service worker cannot call the API with my auth). This
        // NEVER falls through to adopting the call (H4) — not when
        // the decline RPC fails, and not when the call was already
        // accepted elsewhere (that would open the mic on a call the
        // user just refused).
        if (call.status === "ringing" && call.callee_id === meId) {
          const declined = await declineChatCall(call.id).catch(() => null);
          if (declined && !busyWithOther) {
            const name = await fetchProfileName(call.caller_id).catch(() => null);
            finishWith(declined, name ?? undefined);
          } else if (!declined && !busyWithOther) {
            // Decline failed: show the incoming screen (no mic for a
            // ringing callee) so the user can retry the decline.
            await adoptCall(call);
            setError("কল বাতিল করা যায়নি — আবার চেষ্টা করুন।");
          }
        } else if (isTerminalCallStatus(call.status) && !busyWithOther) {
          const otherId = otherPartyId(call, meId);
          const summary = otherId ? await fetchProfileSummary(otherId).catch(() => null) : null;
          finishWith(call, summary?.name ?? undefined, summary?.avatarUrl ?? null);
        }
        return;
      }
      if (isTerminalCallStatus(call.status)) {
        // Tapped too late: show what happened instead of a dead end.
        const otherId = otherPartyId(call, meId);
        const summary = otherId ? await fetchProfileSummary(otherId).catch(() => null) : null;
        finishWith(call, summary?.name ?? undefined, summary?.avatarUrl ?? null);
        return;
      }
      if (call.status === "ringing" && isRingExpired(call)) {
        const missed = await missChatCall(call.id).catch(() => null);
        if (missed) finishWith(missed);
        return;
      }
      await adoptCall(call, undefined, undefined, { resume: call.status === "accepted" });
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
        await adoptCall(live, undefined, undefined, { resume: live.status === "accepted" });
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
    let cancelled = false;
    const timer = setTimeout(
      () => {
        // Retry the missed transition (M6): one failed RPC used to
        // leave a dead ringing screen up forever. After the last
        // retry, finish locally as missed — the ring is over either
        // way and the row expires server-side.
        void (async () => {
          for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt > 0) await new Promise((r) => setTimeout(r, 2_000 * attempt));
            if (cancelled || activeRef.current?.call.id !== call.id) return;
            if (activeRef.current?.call.status !== "ringing") return;
            try {
              const fresh = await missChatCall(call.id);
              if (cancelled) return;
              if (isTerminalCallStatus(fresh.status)) {
                finishWith(fresh);
                return;
              }
            } catch {
              // fall through to retry
            }
          }
          if (!cancelled && activeRef.current?.call.id === call.id) {
            finishWith({ ...call, status: "missed", ended_at: new Date().toISOString() });
          }
        })();
      },
      Math.max(0, ringRemainingMs(call)) + 250,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [active, finishWith]);

  // ------------------------------------------------------------ ticker
  useEffect(() => {
    if (!active || isTerminalCallStatus(active.call.status)) return;
    const id = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(id);
  }, [active]);

  // --------------------------------- ringtone + ringback + vibration
  // Unlock the shared AudioContext on the first tap anywhere, so a
  // ring arriving later can actually sound (autoplay policy).
  useEffect(() => {
    installRingtoneUnlock();
  }, []);

  const ringKind = screen === "incoming" ? "incoming" : screen === "outgoing" ? "outgoing" : null;
  const ringCallId = ringKind ? (active?.call.id ?? null) : null;
  useEffect(() => {
    if (!ringKind || !ringCallId) return;
    // Incoming: loud ringtone + vibration. Outgoing: ringback tone
    // so the caller hears the other phone ringing. Stops on answer,
    // reject, cancel or timeout (screen change / unmount).
    const stop = startRing(ringKind);
    return stop;
  }, [ringKind, ringCallId]);

  // Unmount cleanup (M5): never leak a live mic/engine/timer when
  // the layout unmounts (sign-out, route teardown).
  const closeEngineRef = useRef(closeEngine);
  closeEngineRef.current = closeEngine;
  useEffect(
    () => () => {
      if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current);
      closeEngineRef.current();
      try {
        navigator.vibrate?.(0);
      } catch {
        // ignore
      }
      const el = audioRef.current;
      if (el) el.srcObject = null;
    },
    [],
  );

  // Wake lock during a live call: the screen must not sleep (and
  // kill camera/ring) mid-conversation. Best-effort; re-requested
  // when the tab becomes visible again (the OS drops it on hide).
  useEffect(() => {
    if (!active || isTerminalCallStatus(active.call.status)) return;
    let lock: { release: () => Promise<void> } | null = null;
    let cancelled = false;
    const request = async () => {
      try {
        const nav = navigator as Navigator & {
          wakeLock?: { request: (type: "screen") => Promise<{ release: () => Promise<void> }> };
        };
        const next = await nav.wakeLock?.request("screen");
        if (cancelled) void next?.release().catch(() => {});
        else lock = next ?? null;
      } catch {
        // Unsupported / not visible: call continues without it.
      }
    };
    void request();
    const onVisible = () => {
      if (document.visibilityState === "visible") void request();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
      void lock?.release().catch(() => {});
    };
  }, [active]);

  // Attach preview/remote streams to the <video> elements. Which
  // stream is main vs PiP depends on swap + screen; audio always
  // plays through the hidden <audio> element (speaker/recording).
  const mainIsLocal = cameraOn && (screen === "outgoing" || (screen === "in-call" && swapped));
  const mainIsRemote = remoteVideoOn && screen === "in-call" && !swapped;
  const pipIsLocal = cameraOn && screen === "in-call" && !swapped;
  const pipIsRemote = remoteVideoOn && screen === "in-call" && swapped;
  useEffect(() => {
    const main = mainVideoRef.current;
    if (main) {
      const stream = mainIsLocal ? localStream : mainIsRemote ? remoteVideoStream : null;
      if (main.srcObject !== stream) main.srcObject = stream;
      if (stream) void main.play().catch(() => {});
    }
    const pip = pipVideoRef.current;
    if (pip) {
      const stream = pipIsLocal ? localStream : pipIsRemote ? remoteVideoStream : null;
      if (pip.srcObject !== stream) pip.srcObject = stream;
      if (stream) void pip.play().catch(() => {});
    }
  }, [mainIsLocal, mainIsRemote, pipIsLocal, pipIsRemote, localStream, remoteVideoStream, screen]);

  // Speaker toggle only where setSinkId exists.
  useEffect(() => {
    const el = audioRef.current as (HTMLAudioElement & { setSinkId?: unknown }) | null;
    setSpeakerSupported(typeof el?.setSinkId === "function");
  }, [active]);

  // ------------------------------------------------------------ actions
  const answer = useCallback(
    async (withVideo: boolean) => {
      const current = activeRef.current;
      if (!current || actionBusyRef.current) return;
      actionBusyRef.current = true;
      setActionBusy(true);
      try {
        await answerOnce(current, withVideo);
      } finally {
        actionBusyRef.current = false;
        setActionBusy(false);
      }
      // answerOnce below reads only refs + the two deps.
    },
    [ensureEngine, finishWith],
  );

  const answerOnce = async (current: ActiveCall, withVideo: boolean) => {
    setError(null);
    const engine = await ensureEngine(current.call);
    try {
      // Mic BEFORE accepting: if it fails I stay on the incoming
      // screen with guidance instead of answering into silence.
      // Answering a video call audio-only leaves my camera off; I
      // can still turn it on mid-call (no renegotiation).
      await engine?.prepareMedia({ video: withVideo });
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
  };

  const hangUp = useCallback(async () => {
    const current = activeRef.current;
    const meId = myIdRef.current;
    if (!current || !meId || actionBusyRef.current) return;
    actionBusyRef.current = true;
    setActionBusy(true);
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
      if (call.status === "ringing") {
        // Failed decline/cancel (H4): stay on screen with an error
        // so the user can retry — clearing locally would let the
        // realtime row re-adopt the same ringing call in a loop.
        setError("কল বাতিল করা যায়নি — ইন্টারনেট দেখে আবার চেষ্টা করুন।");
      } else {
        // Server unreachable mid-call: still leave locally (mic
        // off); the row expires server-side.
        closeEngine();
        setActive(null);
        setNeedsResumeTap(null);
      }
    } finally {
      actionBusyRef.current = false;
      setActionBusy(false);
    }
  }, [closeEngine, finishWith]);

  const toggleMute = useCallback(() => {
    setMuted((m) => {
      mutedRef.current = !m;
      engineRef.current?.setMuted(!m);
      // Muted mic must be silent in the recording too.
      recorderRef.current?.recorder.setMuted(!m);
      return !m;
    });
  }, []);

  const toggleCamera = useCallback(async () => {
    const engine = engineRef.current;
    if (!engine || cameraBusyRef.current) return;
    cameraBusyRef.current = true;
    try {
      // On an audio call this is the video upgrade; on a video call
      // it is the camera on/off toggle. Either way replaceTrack.
      await engine.setCameraOn(!engine.cameraOn);
      setCameraFacing(engine.cameraFacing);
    } finally {
      cameraBusyRef.current = false;
    }
  }, []);

  const switchCamera = useCallback(async () => {
    const engine = engineRef.current;
    if (!engine || cameraBusyRef.current) return;
    cameraBusyRef.current = true;
    try {
      if (await engine.switchCamera()) setCameraFacing(engine.cameraFacing);
    } finally {
      cameraBusyRef.current = false;
    }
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
  const otherName = active?.otherName ?? (call ? callKindLabelBn(call.kind) : "অডিও কল");
  const duration = call ? callDurationSeconds(call, nowMs) : null;
  const statusLine = !call
    ? "কল করা হচ্ছে…"
    : screen === "outgoing"
      ? call.kind === "video"
        ? "ভিডিও কল করা হচ্ছে… রিং হচ্ছে"
        : "কল করা হচ্ছে… রিং হচ্ছে"
      : screen === "incoming"
        ? incomingCallLabelBn(call.kind)
        : screen === "in-call"
          ? connection === "connected"
            ? formatCallDuration(duration ?? 0)
            : connection === "reconnecting"
              ? "আবার সংযোগ হচ্ছে…"
              : connection === "failed"
                ? "সংযোগ হচ্ছে না — নেটওয়ার্ক দেখুন"
                : "সংযোগ হচ্ছে…"
          : callResultLabel(call, myId);
  const hasMainVideo = mainIsLocal || mainIsRemote;
  const hasPip = pipIsLocal || pipIsRemote;
  const mirrorMain = mainIsLocal && cameraFacing === "user";
  const mirrorPip = pipIsLocal && cameraFacing === "user";

  return (
    <div
      className="fixed inset-0 z-[70] flex flex-col items-center justify-between overflow-hidden bg-[#063f3d] px-6 pt-[max(3rem,env(safe-area-inset-top))] pb-[max(2.5rem,env(safe-area-inset-bottom))] text-white print:hidden"
      role="dialog"
      aria-label={call ? callKindLabelBn(call.kind) : "অডিও কল"}
    >
      {/* Remote voice. autoPlay + the answer tap satisfy autoplay rules.
          Video elements are muted: sound always comes through here so
          speaker routing + recording keep one path. */}
      <audio ref={audioRef} autoPlay playsInline className="hidden" />

      {/* Fullscreen main video: remote normally, my preview while an
          outgoing video call rings or after a PiP swap tap. */}
      {hasMainVideo && (
        <video
          ref={mainVideoRef}
          autoPlay
          muted
          playsInline
          className="absolute inset-0 h-full w-full object-cover"
          style={mirrorMain ? { transform: "scaleX(-1)" } : undefined}
        />
      )}
      {hasMainVideo && (
        <div
          aria-hidden
          className="absolute inset-x-0 top-0 h-40 bg-gradient-to-b from-black/60 to-transparent"
        />
      )}
      {hasMainVideo && (
        <div
          aria-hidden
          className="absolute inset-x-0 bottom-0 h-44 bg-gradient-to-t from-black/60 to-transparent"
        />
      )}

      {/* Local PiP preview (tap to swap when both cameras are on). */}
      {hasPip && (
        <button
          type="button"
          aria-label="ছোট/বড় ছবি বদলান"
          onClick={() => {
            if (cameraOn && remoteVideoOn) setSwapped((v) => !v);
          }}
          className="absolute top-[max(6.5rem,env(safe-area-inset-top))] right-4 z-20 aspect-[3/4] w-24 overflow-hidden rounded-2xl border-2 border-white/60 bg-black shadow-xl sm:w-28"
        >
          <video
            ref={pipVideoRef}
            autoPlay
            muted
            playsInline
            className="h-full w-full object-cover"
            style={mirrorPip ? { transform: "scaleX(-1)" } : undefined}
          />
        </button>
      )}

      <div className="relative z-10 flex flex-col items-center gap-4 text-center">
        {!hasMainVideo && (
          <span className={screen === "incoming" ? "animate-pulse" : ""}>
            <UserAvatar
              name={otherName}
              avatarPath={active?.otherAvatarUrl}
              className="h-28 w-28"
              textClassName="text-4xl"
            />
          </span>
        )}
        <div>
          <div className="text-2xl font-bold break-words drop-shadow">{otherName}</div>
          <div className="mt-1 text-base text-white/85 drop-shadow" aria-live="polite">
            {statusLine}
          </div>
          {/* Recording transparency (0085): never secret. The red-dot
              notice stays for the whole connected call on BOTH
              phones; ringing screens say the call will be recorded.
              (Audio recording; wording unchanged for video calls.) */}
          {screen === "in-call" && needsResumeTap !== call?.id && (
            <div
              className="mt-3 inline-flex items-center gap-2 rounded-full bg-black/40 px-4 py-1.5 text-sm font-bold"
              role="status"
            >
              <span
                aria-hidden
                className={`h-2.5 w-2.5 rounded-full bg-red-500 ${recordingState === "recording" ? "animate-pulse" : "opacity-40"}`}
              />
              {recordingState === "recording"
                ? "কল রেকর্ড হচ্ছে"
                : recordingState === "not-recording"
                  ? "এই ফোনে রেকর্ড হচ্ছে না"
                  : "রেকর্ডিং শুরু হচ্ছে…"}
            </div>
          )}
          {screen === "in-call" && needsResumeTap === call?.id && (
            <div className="mt-3 flex flex-col items-center gap-3">
              <p className="max-w-sm text-sm text-white/85">
                কলটি চলমান আছে। মাইক্রোফোন এখনো বন্ধ — কলে ফিরতে ট্যাপ করুন। এই কল রেকর্ড করা হবে।
              </p>
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => void resumeCall()}
                className="rounded-full bg-emerald-500 px-8 py-3 text-base font-bold text-white shadow-lg transition-transform active:scale-95 disabled:opacity-50"
              >
                কলে ফিরুন
              </button>
            </div>
          )}
          {(screen === "incoming" || screen === "outgoing") && (
            <div className="mt-3 inline-flex items-center gap-2 rounded-full bg-black/40 px-4 py-1.5 text-sm font-semibold text-white/90">
              <span aria-hidden className="h-2.5 w-2.5 rounded-full bg-red-500" />
              এই কল রেকর্ড করা হবে
            </div>
          )}
        </div>
        {error && (
          <p className="max-w-sm rounded-xl bg-black/40 px-4 py-3 text-sm leading-relaxed">
            {error}
          </p>
        )}
        {turnMissing && call && !isTerminalCallStatus(call.status) && (
          <p
            className="max-w-sm rounded-xl bg-amber-500/90 px-4 py-3 text-sm leading-relaxed font-semibold text-black"
            role="alert"
          >
            {TURN_MISSING_LABEL_BN}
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

      <div className="relative z-10 flex max-w-full flex-wrap items-end justify-center gap-x-5 gap-y-3 sm:gap-x-8">
        {screen === "incoming" && call?.kind !== "video" && (
          <>
            <CallButton
              label="বাতিল"
              className="bg-red-600"
              disabled={actionBusy}
              onClick={() => void hangUp()}
              icon={<PhoneOff className="h-8 w-8" />}
            />
            <CallButton
              label="উত্তর দিন"
              className="animate-bounce bg-emerald-500"
              disabled={actionBusy}
              onClick={() => void answer(false)}
              icon={<Phone className="h-8 w-8" />}
            />
          </>
        )}
        {screen === "incoming" && call?.kind === "video" && (
          <>
            <CallButton
              label="বাতিল"
              className="bg-red-600"
              disabled={actionBusy}
              onClick={() => void hangUp()}
              icon={<PhoneOff className="h-8 w-8" />}
            />
            <CallButton
              label="অডিওতে উত্তর"
              className="bg-white/20"
              disabled={actionBusy}
              onClick={() => void answer(false)}
              icon={<Phone className="h-7 w-7" />}
              small
            />
            <CallButton
              label="ভিডিওতে উত্তর"
              className="animate-bounce bg-emerald-500"
              disabled={actionBusy}
              onClick={() => void answer(true)}
              icon={<Video className="h-8 w-8" />}
            />
          </>
        )}
        {screen === "outgoing" && (
          <>
            {call?.kind === "video" && (
              <CallButton
                label={cameraOn ? "ক্যামেরা বন্ধ" : "ক্যামেরা চালু"}
                className={cameraOn ? "bg-white/20" : "bg-white text-[#063f3d]"}
                onClick={() => void toggleCamera()}
                icon={cameraOn ? <Video className="h-7 w-7" /> : <VideoOff className="h-7 w-7" />}
                small
              />
            )}
            <CallButton
              label="কল বাতিল"
              className="bg-red-600"
              disabled={actionBusy}
              onClick={() => void hangUp()}
              icon={<PhoneOff className="h-8 w-8" />}
            />
            {cameraOn && (
              <CallButton
                label="ক্যামেরা ঘোরান"
                className="bg-white/20"
                onClick={() => void switchCamera()}
                icon={<SwitchCamera className="h-7 w-7" />}
                small
              />
            )}
          </>
        )}
        {screen === "in-call" && (
          <>
            <CallButton
              label={muted ? "শব্দ চালু" : "নীরব"}
              className={muted ? "bg-white text-[#063f3d]" : "bg-black/35"}
              onClick={toggleMute}
              icon={muted ? <MicOff className="h-7 w-7" /> : <Mic className="h-7 w-7" />}
              small
            />
            {needsResumeTap !== call?.id && (
              <CallButton
                label={cameraOn ? "ক্যামেরা বন্ধ" : "ক্যামেরা চালু"}
                className={cameraOn ? "bg-black/35" : "bg-white text-[#063f3d]"}
                onClick={() => void toggleCamera()}
                icon={cameraOn ? <Video className="h-7 w-7" /> : <VideoOff className="h-7 w-7" />}
                small
              />
            )}
            <CallButton
              label="কল শেষ"
              className="bg-red-600"
              disabled={actionBusy}
              onClick={() => void hangUp()}
              icon={<PhoneOff className="h-8 w-8" />}
            />
            {cameraOn && (
              <CallButton
                label="ক্যামেরা ঘোরান"
                className="bg-black/35"
                onClick={() => void switchCamera()}
                icon={<SwitchCamera className="h-7 w-7" />}
                small
              />
            )}
            {speakerSupported && (
              <CallButton
                label={speakerOn ? "স্পিকার বন্ধ" : "স্পিকার"}
                className={speakerOn ? "bg-white text-[#063f3d]" : "bg-black/35"}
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
  disabled,
}: {
  label: string;
  className: string;
  onClick: () => void;
  icon: React.ReactNode;
  small?: boolean;
  disabled?: boolean;
}) {
  return (
    <span className="flex flex-col items-center gap-2">
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        aria-label={label}
        className={`flex ${small ? "h-14 w-14" : "h-[72px] w-[72px]"} items-center justify-center rounded-full shadow-lg transition-transform active:scale-95 disabled:opacity-50 ${className}`}
      >
        {icon}
      </button>
      <span className="text-sm font-semibold">{label}</span>
    </span>
  );
}
