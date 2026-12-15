import { supabase } from "@/integrations/supabase/client";
import {
  callChannelName,
  parseSignalMessage,
  type IceServerConfig,
  type SignalMessage,
} from "@/lib/chat-call";

/**
 * WebRTC audio+video engine for one 1-to-1 call (Phase 2 + 0098).
 *
 * Signaling: offer/answer/ICE over a Supabase Realtime broadcast
 * channel `call:<call-id>`, opened PRIVATE first — migration 0082's
 * realtime.messages policies authorize only the caller and callee of
 * that call. If the private join is refused (Realtime Authorization
 * not enabled on the project), it falls back to a public channel of
 * the same unguessable name so calls still work; every payload is
 * validated (this call, from the other party, sane shapes) either way
 * via parseSignalMessage. The fallback is logged loudly.
 *
 * Flow: the caller joins + opens the mic (and camera for a video
 * call) while ringing, and sends the offer only once the DB row
 * flips to accepted. The callee joins on the incoming screen
 * (buffering signals), and on answer opens media, accepts, then
 * sends 'ready'. 'ready' makes the peer re-send its last
 * offer/answer, which closes the race where a signal was broadcast
 * before the other side had joined the channel.
 *
 * VIDEO WITHOUT RENEGOTIATION: the peer connection ALWAYS negotiates
 * a video m-line (addTransceiver 'video', sendrecv, null track when
 * the camera is off). Turning the camera on/off, upgrading an audio
 * call to video, or flipping front/back is therefore just
 * sender.replaceTrack(...) — no new offer/answer, so it works
 * mid-call and cannot glare with an ICE restart. (Against a very old
 * client whose offer has no video m-line the camera simply has
 * nowhere to send; audio is unaffected.)
 *
 * ICE restart: on a transient disconnect the caller re-offers with
 * iceRestart; the callee asks for that by sending 'ready' again.
 * A connect watchdog (below) covers the case ICE never leaves
 * 'checking' — previously that hung the call screen forever.
 *
 * SIGNALING REJOIN: if the broadcast channel drops AFTER a
 * successful subscribe (network blip, socket recycle), the engine
 * rejoins with backoff and re-sends 'ready' so the peer re-sends
 * whatever offer/answer/ICE-restart we missed. Without this a drop
 * silently killed all further signaling for the call.
 */

export type CallConnectionState = "connecting" | "connected" | "reconnecting" | "failed" | "closed";

export interface CallEngineEvents {
  /** Remote AUDIO stream (recording + speaker output). */
  onRemoteStream: (stream: MediaStream) => void;
  /** Remote VIDEO stream + whether a live (unmuted) video track is
   * arriving — false means the peer's camera is off / not sending. */
  onRemoteVideoStream?: (stream: MediaStream, hasVideo: boolean) => void;
  /** My local stream (mic + camera when on), for the PiP preview. */
  onLocalStream?: (stream: MediaStream | null) => void;
  /** My camera turned on/off (toggle, switch, fallback). */
  onCameraState?: (on: boolean) => void;
  /** Camera could not open (denied/missing/busy): the call continues
   * audio-only; the UI toasts Bangla guidance. */
  onCameraError?: (error: unknown) => void;
  onConnectionState: (state: CallConnectionState) => void;
  /** The other side signalled hangup (DB row is the source of truth). */
  onHangupSignal: () => void;
}

/**
 * How long ICE may sit in checking/connecting after negotiation
 * starts before we force an ICE restart. 25s is far past a healthy
 * connect (usually <3s) and well inside a user's patience; restarts
 * are capped (MAX_RESTART_ATTEMPTS) and then the call fails honestly
 * instead of spinning on "সংযোগ হচ্ছে…" forever.
 */
export const CALL_CONNECT_TIMEOUT_MS = 60_000;
export const MAX_RESTART_ATTEMPTS = 3;
/** Signaling rejoin backoff after a post-subscribe channel drop. */
export const SIGNALING_REJOIN_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;

/** Plain Bangla guidance for microphone failures. */
export function micErrorLabel(error: unknown): string {
  const name = (error as { name?: string } | null)?.name ?? "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "মাইক্রোফোনের অনুমতি দেওয়া হয়নি। ব্রাউজারের সেটিংসে এই অ্যাপের জন্য মাইক্রোফোন চালু করে আবার চেষ্টা করুন।";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return "মাইক্রোফোন পাওয়া যায়নি। হেডফোন/মাইক ঠিকমতো লাগানো আছে কিনা দেখুন।";
  }
  if (name === "NotReadableError") {
    return "মাইক্রোফোন অন্য অ্যাপ ব্যবহার করছে। অন্য কল/অ্যাপ বন্ধ করে আবার চেষ্টা করুন।";
  }
  return "মাইক্রোফোন চালু করা যায়নি — আবার চেষ্টা করুন।";
}

/** Plain Bangla guidance for camera failures (call stays audio). */
export function cameraErrorLabel(error: unknown): string {
  const name = (error as { name?: string } | null)?.name ?? "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "ক্যামেরার অনুমতি দেওয়া হয়নি — অডিও কল চলবে। ব্রাউজারের সেটিংসে ক্যামেরা চালু করে আবার চেষ্টা করুন।";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return "ক্যামেরা পাওয়া যায়নি — অডিও কল চলবে।";
  }
  if (name === "NotReadableError") {
    return "ক্যামেরা অন্য অ্যাপ ব্যবহার করছে — অডিও কল চলবে।";
  }
  return "ক্যামেরা চালু করা যায়নি — অডিও কল চলবে।";
}

const AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
};

/** Modest video: clear on a phone, kind to shop/mobile data. */
export function videoConstraints(
  facingMode: "user" | "environment" = "user",
): MediaTrackConstraints {
  return {
    facingMode: { ideal: facingMode },
    width: { ideal: 640 },
    height: { ideal: 480 },
    frameRate: { ideal: 24, max: 30 },
  };
}

export async function openMicrophone(): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("এই ফোন/ব্রাউজারে অডিও কল চলবে না।");
  }
  return navigator.mediaDevices.getUserMedia({ audio: AUDIO_CONSTRAINTS, video: false });
}

type Channel = ReturnType<typeof supabase.channel>;

export class CallEngine {
  private pc: RTCPeerConnection | null = null;
  private channel: Channel | null = null;
  /** Which channel flavour actually joined, so a rejoin rejoins the
   * SAME kind (private vs public) the peer is on. */
  private channelPrivate = true;
  private localStream: MediaStream | null = null;
  private remoteStream = new MediaStream();
  private remoteVideoStream = new MediaStream();
  private videoTransceiver: RTCRtpTransceiver | null = null;
  private cameraTrack: MediaStreamTrack | null = null;
  private facingMode: "user" | "environment" = "user";
  private pendingIce: RTCIceCandidateInit[] = [];
  private bufferedOffer: SignalMessage | null = null;
  private lastOfferSdp: string | null = null;
  private lastAnswerSdp: string | null = null;
  private answered = false;
  private closed = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private restartAttempts = 0;
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private rejoinTimer: ReturnType<typeof setTimeout> | null = null;
  private rejoinAttempts = 0;
  private joinPromise: Promise<void> | null = null;
  private preparePromise: Promise<{ cameraOn: boolean }> | null = null;
  private offerPromise: Promise<void> | null = null;
  private terminalFailureSent = false;
  private lastReadyRestartAt = 0;
  /** Video call: camera wanted, but opened only AFTER media
   * connects. Negotiating offer/answer with a live camera track
   * attached never connected on the user's phones (audio calls,
   * which negotiate the same video m-line with a null track,
   * connect fine) — so a video call now negotiates exactly like
   * an audio call and the camera joins via replaceTrack on
   * connect, which needs no renegotiation. */
  private pendingVideo = false;
  private mediaConnected = false;

  constructor(
    private opts: {
      callId: string;
      myId: string;
      otherUserId: string;
      isCaller: boolean;
      iceServers: IceServerConfig[];
      events: CallEngineEvents;
    },
  ) {}

  // ---------------------------------------------------------- signaling
  /** Join the signaling channel (idempotent, in-flight safe). */
  async joinSignaling(): Promise<void> {
    if (this.channel || this.closed) return;
    if (this.joinPromise) return this.joinPromise;
    this.joinPromise = this.joinSignalingOnce().finally(() => {
      this.joinPromise = null;
    });
    return this.joinPromise;
  }

  private async joinSignalingOnce(): Promise<void> {
    if (this.channel || this.closed) return;
    const name = callChannelName(this.opts.callId);
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (session?.access_token) await supabase.realtime.setAuth(session.access_token);
    } catch {
      // setAuth failure surfaces as a private-join refusal below.
    }
    // Private first, with one retry: both peers must land on the same
    // channel type, so a transient refusal must not split signaling
    // (one side private, the other public) before the fallback.
    const joined =
      (await this.tryJoin(name, true).catch(() => null)) ??
      (await this.tryJoin(name, true).catch(() => null));
    if (joined) {
      this.channel = joined;
      this.channelPrivate = true;
    } else {
      console.warn(
        "[chat-call] private signaling channel refused; falling back to unguessable public channel",
      );
      this.channel = await this.tryJoin(name, false);
      this.channelPrivate = false;
    }
    this.rejoinAttempts = 0;
    this.sendSignal({ kind: "ready" });
  }

  private tryJoin(name: string, isPrivate: boolean): Promise<Channel> {
    return new Promise((resolve, reject) => {
      const channel = supabase.channel(name, {
        config: { private: isPrivate, broadcast: { self: false, ack: false } },
      });
      let settled = false;
      // H5: AWAIT removeChannel before rejecting. supabase.channel()
      // returns the EXISTING channel for a name that is still
      // registered, so retrying while removal is in flight reuses a
      // half-dead channel and .on() after subscribe throws — the
      // retry then never actually retries.
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void supabase
          .removeChannel(channel)
          .catch(() => {})
          .then(() => reject(error));
      };
      const timer = setTimeout(() => {
        fail(new Error("signaling join timed out"));
      }, 8_000);
      channel.on("broadcast", { event: "signal" }, ({ payload }) => {
        const msg = parseSignalMessage(payload, {
          callId: this.opts.callId,
          otherUserId: this.opts.otherUserId,
        });
        if (msg) void this.handleSignal(msg).catch(() => {});
      });
      channel.subscribe((status, err) => {
        if (status === "SUBSCRIBED") {
          if (settled) {
            // Timed out first: do not leak a live channel.
            void supabase.removeChannel(channel).catch(() => {});
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve(channel);
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
          if (!settled) {
            fail(err instanceof Error ? err : new Error(`signaling ${status}`));
          } else if (this.channel === channel && !this.closed) {
            // Post-subscribe drop: the channel we were using died.
            // Rejoin (same flavour) with backoff and re-send 'ready'
            // so the peer replays offer/answer/restart we missed.
            console.warn(`[chat-call] signaling channel dropped (${status}); rejoining`);
            this.channel = null;
            void supabase
              .removeChannel(channel)
              .catch(() => {})
              .then(() => this.scheduleRejoin());
          }
        }
      });
    });
  }

  private scheduleRejoin(): void {
    if (this.closed || this.channel || this.rejoinTimer) return;
    const delay =
      SIGNALING_REJOIN_DELAYS_MS[
        Math.min(this.rejoinAttempts, SIGNALING_REJOIN_DELAYS_MS.length - 1)
      ] ?? 15_000;
    this.rejoinAttempts++;
    this.rejoinTimer = setTimeout(() => {
      this.rejoinTimer = null;
      if (this.closed || this.channel) return;
      // Rejoin the SAME flavour the peer is on first; if that now
      // refuses, fall back through the normal join path (private
      // retry, then public) rather than giving up on signaling.
      void this.tryJoin(callChannelName(this.opts.callId), this.channelPrivate)
        .then((channel) => {
          if (this.closed) {
            void supabase.removeChannel(channel).catch(() => {});
            return;
          }
          this.channel = channel;
          this.rejoinAttempts = 0;
          this.sendSignal({ kind: "ready" });
        })
        .catch(() => {
          if (!this.closed) {
            void this.joinSignaling().catch(() => this.scheduleRejoin());
          }
        });
    }, delay);
  }

  private sendSignal(partial: Partial<SignalMessage> & { kind: SignalMessage["kind"] }): void {
    if (!this.channel || this.closed) return;
    const payload: SignalMessage = {
      callId: this.opts.callId,
      from: this.opts.myId,
      ...partial,
    };
    void this.channel.send({ type: "broadcast", event: "signal", payload });
  }

  // -------------------------------------------------------------- media
  /**
   * Open mic (and camera when video) and build the peer connection
   * (idempotent). Camera failure never kills the call: it falls back
   * to audio-only, reports via onCameraError, and resolves with
   * cameraOn=false so the UI can toast. Mic failure still throws.
   */
  async prepareMedia(opts?: { video?: boolean }): Promise<{ cameraOn: boolean }> {
    if (this.closed) return { cameraOn: false };
    if (this.pc) {
      // Already prepared (e.g. caller ringing): a video request
      // before connect is queued until media connects (see
      // pendingVideo); after connect it is a plain camera-on.
      if (opts?.video && !this.cameraTrack) {
        if (!this.mediaConnected) {
          this.pendingVideo = true;
          return { cameraOn: false };
        }
        const on = await this.setCameraOn(true).catch(() => false);
        return { cameraOn: on };
      }
      return { cameraOn: this.cameraTrack !== null };
    }
    // In-flight guard (M5): pc is only set after media opens, so two
    // concurrent calls would open two streams and leak one.
    if (this.preparePromise) return this.preparePromise;
    if (opts?.video) this.pendingVideo = true;
    this.preparePromise = this.prepareMediaOnce(false).finally(() => {
      this.preparePromise = null;
    });
    return this.preparePromise;
  }

  private async openLocalMedia(video: boolean): Promise<MediaStream> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("এই ফোন/ব্রাউজারে অডিও কল চলবে না।");
    }
    if (!video) return openMicrophone();
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: AUDIO_CONSTRAINTS,
        video: videoConstraints(this.facingMode),
      });
    } catch (cameraError) {
      // Camera denied/missing/busy (or mic+camera combo refused):
      // retry mic-only. If the MIC is the problem that retry throws
      // the real mic error; if only the camera was, the call goes
      // ahead audio-only and the UI explains in Bangla.
      const micOnly = await openMicrophone();
      this.opts.events.onCameraError?.(cameraError);
      return micOnly;
    }
  }

  private async prepareMediaOnce(video: boolean): Promise<{ cameraOn: boolean }> {
    if (this.pc || this.closed) return { cameraOn: this.cameraTrack !== null };
    this.localStream = await this.openLocalMedia(video);
    if (this.closed) {
      this.localStream.getTracks().forEach((t) => t.stop());
      this.localStream = null;
      return { cameraOn: false };
    }
    // Plain config, exactly as the pre-video build that connected
    // reliably: max-bundle + candidate pooling (PR70) coincided
    // with calls ringing but never connecting on mobile networks.
    const pc = new RTCPeerConnection({ iceServers: this.opts.iceServers });
    this.pc = pc;
    for (const track of this.localStream.getAudioTracks()) {
      pc.addTrack(track, this.localStream);
    }
    // Always negotiate the video m-line (see header): camera on/off
    // and audio->video upgrade are replaceTrack, never renegotiation.
    this.cameraTrack = null;
    this.videoTransceiver = pc.addTransceiver("video", { direction: "sendrecv" });
    this.preferVp8();
    this.applyVideoBitrate();
    this.opts.events.onLocalStream?.(this.localStream);
    this.opts.events.onCameraState?.(this.cameraTrack !== null);
    pc.ontrack = (event) => {
      const track = event.track;
      if (track.kind === "audio") {
        if (!this.remoteStream.getTracks().includes(track)) {
          this.remoteStream.addTrack(track);
        }
        this.opts.events.onRemoteStream(this.remoteStream);
        return;
      }
      if (track.kind === "video") {
        for (const old of this.remoteVideoStream.getVideoTracks()) {
          if (old !== track) this.remoteVideoStream.removeTrack(old);
        }
        if (!this.remoteVideoStream.getTracks().includes(track)) {
          this.remoteVideoStream.addTrack(track);
        }
        // mute/unmute tell the UI the peer camera went off/on
        // (replaceTrack(null) mutes the receiving track).
        track.onmute = () => this.emitRemoteVideo();
        track.onunmute = () => this.emitRemoteVideo();
        track.onended = () => this.emitRemoteVideo();
        this.emitRemoteVideo();
      }
    };
    pc.onicecandidate = (event) => {
      this.sendSignal({
        kind: "ice",
        candidate: event.candidate?.candidate ?? "",
        sdpMid: event.candidate?.sdpMid ?? null,
        sdpMLineIndex: event.candidate?.sdpMLineIndex ?? null,
      });
    };
    pc.oniceconnectionstatechange = () => this.onIceState(pc.iceConnectionState);
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "connected") {
        this.onConnected();
      } else if (pc.connectionState === "failed") {
        this.scheduleRestart(true);
      }
    };
    // An offer that arrived before media/PC existed (callee).
    if (this.bufferedOffer) {
      const offer = this.bufferedOffer;
      this.bufferedOffer = null;
      await this.handleSignal(offer);
    }
    return { cameraOn: this.cameraTrack !== null };
  }

  private emitRemoteVideo(): void {
    const live = this.remoteVideoStream
      .getVideoTracks()
      .some((t) => t.readyState === "live" && !t.muted);
    this.opts.events.onRemoteVideoStream?.(this.remoteVideoStream, live);
  }

  /** Cap video send bitrate (~800kbps) so video cannot starve audio
   * on a weak uplink. Best-effort: some browsers reject parameters. */
  private applyVideoBitrate(): void {
    const sender = this.videoTransceiver?.sender;
    if (!sender?.getParameters || !sender.setParameters) return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
      params.encodings[0]!.maxBitrate = 800_000;
      params.encodings[0]!.maxFramerate = 24;
      void sender.setParameters(params).catch(() => {});
    } catch {
      // Bitrate cap is an optimisation, never a call blocker.
    }
  }

  get cameraOn(): boolean {
    return this.cameraTrack !== null;
  }

  get cameraFacing(): "user" | "environment" {
    return this.facingMode;
  }

  /**
   * Turn my camera on/off mid-call (also the audio->video upgrade).
   * replaceTrack only — no renegotiation. Returns the resulting
   * state; camera failure reports via onCameraError and stays off.
   */
  async setCameraOn(on: boolean): Promise<boolean> {
    if (this.closed) return false;
    if (!on) {
      this.pendingVideo = false;
      const track = this.cameraTrack;
      this.cameraTrack = null;
      if (track) {
        this.localStream?.removeTrack(track);
        track.stop();
      }
      await this.videoTransceiver?.sender.replaceTrack(null).catch(() => {});
      this.opts.events.onLocalStream?.(this.localStream);
      this.opts.events.onCameraState?.(false);
      return false;
    }
    if (this.cameraTrack) return true;
    if (this.pc && !this.mediaConnected) {
      // Never attach a camera track before negotiation connects.
      this.pendingVideo = true;
      return false;
    }
    if (!this.pc) {
      // Media not prepared yet: prepare with video instead.
      const { cameraOn } = await this.prepareMedia({ video: true });
      return cameraOn;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: videoConstraints(this.facingMode),
      });
    } catch (e) {
      this.opts.events.onCameraError?.(e);
      this.opts.events.onCameraState?.(false);
      return false;
    }
    const track = stream.getVideoTracks()[0] ?? null;
    if (!track || this.closed) {
      stream.getTracks().forEach((t) => t.stop());
      return false;
    }
    this.cameraTrack = track;
    this.localStream?.addTrack(track);
    await this.videoTransceiver?.sender.replaceTrack(track).catch(() => {});
    this.applyVideoBitrate();
    this.opts.events.onLocalStream?.(this.localStream);
    this.opts.events.onCameraState?.(true);
    return true;
  }

  /** Flip front/back camera. No-op (false) when the camera is off. */
  async switchCamera(): Promise<boolean> {
    if (this.closed || !this.cameraTrack) return false;
    const next = this.facingMode === "user" ? "environment" : "user";
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: videoConstraints(next),
      });
    } catch (e) {
      this.opts.events.onCameraError?.(e);
      return false;
    }
    const track = stream.getVideoTracks()[0] ?? null;
    if (!track || this.closed) {
      stream.getTracks().forEach((t) => t.stop());
      return false;
    }
    const old = this.cameraTrack;
    this.facingMode = next;
    this.cameraTrack = track;
    if (old) {
      this.localStream?.removeTrack(old);
      old.stop();
    }
    this.localStream?.addTrack(track);
    await this.videoTransceiver?.sender.replaceTrack(track).catch(() => {});
    this.applyVideoBitrate();
    this.opts.events.onLocalStream?.(this.localStream);
    this.opts.events.onCameraState?.(true);
    return true;
  }

  // ----------------------------------------------------- connect health
  /** VP8 first: universally hardware/software supported on Android
   * Chrome; some phones' H.264 packetisation stalls video RTP. */
  private preferVp8(): void {
    const t = this.videoTransceiver;
    if (!t?.setCodecPreferences || typeof RTCRtpSender === "undefined") return;
    try {
      const codecs = RTCRtpSender.getCapabilities?.("video")?.codecs ?? [];
      if (codecs.length === 0) return;
      const vp8 = codecs.filter((c) => /vp8/i.test(c.mimeType));
      const rest = codecs.filter((c) => !/vp8/i.test(c.mimeType));
      if (vp8.length > 0) t.setCodecPreferences([...vp8, ...rest]);
    } catch {
      // Codec preference is an optimisation, never a call blocker.
    }
  }

  private onConnected(): void {
    this.mediaConnected = true;
    this.restartAttempts = 0;
    if (this.pendingVideo && !this.cameraTrack) {
      this.pendingVideo = false;
      // Camera joins after connect via replaceTrack — the exact
      // path the mid-call audio->video upgrade already uses.
      setTimeout(() => {
        if (!this.closed && !this.cameraTrack) void this.setCameraOn(true).catch(() => {});
      }, 300);
    }
    this.terminalFailureSent = false;
    this.clearWatchdog();
    this.opts.events.onConnectionState("connected");
  }

  private onIceState(state: RTCIceConnectionState): void {
    if (this.closed) return;
    if (state === "connected" || state === "completed") {
      this.onConnected();
    } else if (state === "disconnected") {
      this.opts.events.onConnectionState("reconnecting");
      this.scheduleRestart();
    } else if (state === "failed") {
      this.clearWatchdog();
      this.opts.events.onConnectionState("reconnecting");
      this.scheduleRestart(true);
    } else if (state === "checking") {
      this.opts.events.onConnectionState("connecting");
      this.armWatchdog();
    }
  }

  /**
   * Connect watchdog: negotiation has started (offer/answer sent or
   * ICE checking) but media is not connected within
   * CALL_CONNECT_TIMEOUT_MS — force an ICE restart instead of
   * waiting forever. Restarts share the scheduleRestart budget, so
   * repeated watchdog expiries end in the terminal 'failed' state.
   */
  private armWatchdog(): void {
    if (this.closed || this.watchdogTimer) return;
    const ice = this.pc?.iceConnectionState;
    if (ice === "connected" || ice === "completed" || ice === "closed") return;
    this.watchdogTimer = setTimeout(() => {
      this.watchdogTimer = null;
      if (this.closed || !this.pc) return;
      const state = this.pc.iceConnectionState;
      if (state === "connected" || state === "completed" || state === "closed") return;
      console.warn(`[chat-call] connect watchdog fired (ice=${state}); restarting ICE`);
      this.opts.events.onConnectionState("reconnecting");
      this.scheduleRestart(true);
    }, CALL_CONNECT_TIMEOUT_MS);
  }

  private clearWatchdog(): void {
    if (this.watchdogTimer) clearTimeout(this.watchdogTimer);
    this.watchdogTimer = null;
  }

  /**
   * Caller re-offers with ICE restart; callee asks via 'ready'.
   * restartAttempts is incremented HERE and only here — the 'ready'
   * handler used to increment too, so one callee-asked restart
   * burned two attempts and the budget ran out twice as fast.
   */
  private scheduleRestart(immediate = false): void {
    if (this.closed || this.restartTimer) return;
    if (this.restartAttempts >= MAX_RESTART_ATTEMPTS) {
      // Terminal (M6): restarts are exhausted. Report "failed" once;
      // the provider ends the call instead of leaving a dead
      // in-call screen up forever.
      if (!this.terminalFailureSent) {
        this.terminalFailureSent = true;
        this.clearWatchdog();
        this.opts.events.onConnectionState("failed");
      }
      return;
    }
    this.restartTimer = setTimeout(
      () => {
        this.restartTimer = null;
        if (this.closed || !this.pc) return;
        const state = this.pc.iceConnectionState;
        if (state === "connected" || state === "completed" || state === "closed") return;
        this.restartAttempts++;
        if (this.opts.isCaller) {
          void this.sendOffer(true).catch(() => {});
        } else {
          this.sendSignal({ kind: "ready" });
          // The caller re-offers; watch that negotiation too.
          this.armWatchdog();
        }
      },
      immediate ? 500 : 3_000,
    );
  }

  // ---------------------------------------------------------- negotiate
  /** Caller: create + send the offer (after the callee accepted). */
  async sendOffer(iceRestart = false): Promise<void> {
    if (this.offerPromise) return this.offerPromise;
    this.offerPromise = this.sendOfferOnce(iceRestart).finally(() => {
      this.offerPromise = null;
    });
    return this.offerPromise;
  }

  private async sendOfferOnce(iceRestart = false): Promise<void> {
    await this.prepareMedia();
    if (!this.pc || this.closed) return;
    const offer = await this.pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
    await this.pc.setLocalDescription(offer);
    this.lastOfferSdp = offer.sdp ?? null;
    if (this.lastOfferSdp) this.sendSignal({ kind: "offer", sdp: this.lastOfferSdp });
    this.armWatchdog();
  }

  private async handleSignal(msg: SignalMessage): Promise<void> {
    if (this.closed) return;
    switch (msg.kind) {
      case "ready": {
        // Peer (re)joined: re-send what they may have missed, or
        // restart ICE if they are asking because media dropped.
        // NOTE: no restartAttempts increment here — the callee's
        // scheduleRestart already counted this attempt when it sent
        // 'ready'; counting again on this side double-burned the
        // budget (the old bug). The caller counts its own restarts
        // in its scheduleRestart.
        if (this.opts.isCaller && this.pc) {
          const ice = this.pc.iceConnectionState;
          if (this.answered && (ice === "disconnected" || ice === "failed")) {
            // Throttle: a flapping peer channel must not restart
            // ICE in a tight loop.
            if (Date.now() - this.lastReadyRestartAt < 5_000) return;
            this.lastReadyRestartAt = Date.now();
            await this.sendOffer(true);
          } else if (!this.answered && this.lastOfferSdp) {
            this.sendSignal({ kind: "offer", sdp: this.lastOfferSdp });
          }
        } else if (!this.opts.isCaller && this.lastAnswerSdp) {
          this.sendSignal({ kind: "answer", sdp: this.lastAnswerSdp });
        }
        return;
      }
      case "offer": {
        if (this.opts.isCaller || !msg.sdp) return;
        if (!this.pc) {
          this.bufferedOffer = msg;
          return;
        }
        await this.pc.setRemoteDescription({ type: "offer", sdp: msg.sdp });
        await this.flushPendingIce();
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        this.lastAnswerSdp = answer.sdp ?? null;
        if (this.lastAnswerSdp) this.sendSignal({ kind: "answer", sdp: this.lastAnswerSdp });
        this.armWatchdog();
        return;
      }
      case "answer": {
        if (!this.opts.isCaller || !msg.sdp || !this.pc) return;
        if (this.pc.signalingState !== "have-local-offer") return;
        await this.pc.setRemoteDescription({ type: "answer", sdp: msg.sdp });
        this.answered = true;
        await this.flushPendingIce();
        return;
      }
      case "ice": {
        const candidate: RTCIceCandidateInit = {
          candidate: msg.candidate ?? "",
          sdpMid: msg.sdpMid ?? null,
          sdpMLineIndex: msg.sdpMLineIndex ?? null,
        };
        if (!this.pc?.remoteDescription) {
          if (this.pendingIce.length < 100) this.pendingIce.push(candidate);
          return;
        }
        await this.pc.addIceCandidate(candidate).catch(() => {});
        return;
      }
      case "hangup": {
        this.opts.events.onHangupSignal();
        return;
      }
    }
  }

  private async flushPendingIce(): Promise<void> {
    if (!this.pc) return;
    const pending = this.pendingIce;
    this.pendingIce = [];
    for (const candidate of pending) {
      await this.pc.addIceCandidate(candidate).catch(() => {});
    }
  }

  /** Callee: tell the caller I am here and ready for the offer. */
  announceReady(): void {
    this.sendSignal({ kind: "ready" });
  }

  /** My mic+camera stream (recording uses its audio; PiP its video). */
  getLocalStream(): MediaStream | null {
    return this.localStream;
  }

  /** The remote voice stream (for call recording); tracks arrive
   * with ontrack, so check getAudioTracks().length before use. */
  getRemoteStream(): MediaStream {
    return this.remoteStream;
  }

  /** The remote video stream (tracks arrive with ontrack). */
  getRemoteVideoStream(): MediaStream {
    return this.remoteVideoStream;
  }

  setMuted(muted: boolean): void {
    for (const track of this.localStream?.getAudioTracks() ?? []) {
      track.enabled = !muted;
    }
  }

  /** Best-effort hangup signal; the DB transition is authoritative. */
  signalHangup(): void {
    this.sendSignal({ kind: "hangup" });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.clearWatchdog();
    if (this.rejoinTimer) clearTimeout(this.rejoinTimer);
    this.rejoinTimer = null;
    try {
      this.pc?.close();
    } catch {
      // Already closed.
    }
    this.pc = null;
    this.videoTransceiver = null;
    this.cameraTrack = null;
    for (const track of this.localStream?.getTracks() ?? []) track.stop();
    this.localStream = null;
    for (const track of this.remoteStream.getTracks()) track.stop();
    for (const track of this.remoteVideoStream.getTracks()) track.stop();
    this.opts.events.onLocalStream?.(null);
    this.opts.events.onCameraState?.(false);
    if (this.channel) void supabase.removeChannel(this.channel);
    this.channel = null;
    this.opts.events.onConnectionState("closed");
  }
}
