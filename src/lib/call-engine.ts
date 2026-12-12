import { supabase } from "@/integrations/supabase/client";
import {
  callChannelName,
  parseSignalMessage,
  type IceServerConfig,
  type SignalMessage,
} from "@/lib/chat-call";

/**
 * WebRTC audio engine for one 1-to-1 call (Phase 2).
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
 * Flow: the caller joins + opens the mic while ringing, and sends the
 * offer only once the DB row flips to accepted. The callee joins on
 * the incoming screen (buffering signals), and on answer opens the
 * mic, accepts, then sends 'ready'. 'ready' makes the peer re-send
 * its last offer/answer, which closes the race where a signal was
 * broadcast before the other side had joined the channel.
 *
 * ICE restart: on a transient disconnect the caller re-offers with
 * iceRestart; the callee asks for that by sending 'ready' again.
 */

export type CallConnectionState = "connecting" | "connected" | "reconnecting" | "failed" | "closed";

export interface CallEngineEvents {
  onRemoteStream: (stream: MediaStream) => void;
  onConnectionState: (state: CallConnectionState) => void;
  /** The other side signalled hangup (DB row is the source of truth). */
  onHangupSignal: () => void;
}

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

export async function openMicrophone(): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("এই ফোন/ব্রাউজারে অডিও কল চলবে না।");
  }
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: false,
  });
}

type Channel = ReturnType<typeof supabase.channel>;

export class CallEngine {
  private pc: RTCPeerConnection | null = null;
  private channel: Channel | null = null;
  private localStream: MediaStream | null = null;
  private remoteStream = new MediaStream();
  private pendingIce: RTCIceCandidateInit[] = [];
  private bufferedOffer: SignalMessage | null = null;
  private lastOfferSdp: string | null = null;
  private lastAnswerSdp: string | null = null;
  private answered = false;
  private closed = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private restartAttempts = 0;
  private joinPromise: Promise<void> | null = null;
  private preparePromise: Promise<void> | null = null;
  private offerPromise: Promise<void> | null = null;
  private terminalFailureSent = false;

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
    } else {
      console.warn(
        "[chat-call] private signaling channel refused; falling back to unguessable public channel",
      );
      this.channel = await this.tryJoin(name, false);
    }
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
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          fail(err instanceof Error ? err : new Error(`signaling ${status}`));
        }
      });
    });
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

  /** Open the mic and build the peer connection (idempotent). */
  async prepareMedia(): Promise<void> {
    if (this.pc || this.closed) return;
    // In-flight guard (M5): pc is only set after the mic opens, so
    // two concurrent calls would open two mic streams and leak one.
    if (this.preparePromise) return this.preparePromise;
    this.preparePromise = this.prepareMediaOnce().finally(() => {
      this.preparePromise = null;
    });
    return this.preparePromise;
  }

  private async prepareMediaOnce(): Promise<void> {
    if (this.pc || this.closed) return;
    this.localStream = await openMicrophone();
    if (this.closed) {
      this.localStream.getTracks().forEach((t) => t.stop());
      this.localStream = null;
      return;
    }
    const pc = new RTCPeerConnection({ iceServers: this.opts.iceServers });
    this.pc = pc;
    for (const track of this.localStream.getAudioTracks()) {
      pc.addTrack(track, this.localStream);
    }
    pc.ontrack = (event) => {
      for (const track of event.streams[0]?.getAudioTracks() ?? [event.track]) {
        if (!this.remoteStream.getTracks().includes(track)) {
          this.remoteStream.addTrack(track);
        }
      }
      this.opts.events.onRemoteStream(this.remoteStream);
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
        this.restartAttempts = 0;
        this.terminalFailureSent = false;
        this.opts.events.onConnectionState("connected");
      } else if (pc.connectionState === "failed") {
        this.scheduleRestart();
      }
    };
    // An offer that arrived before the mic/PC existed (callee).
    if (this.bufferedOffer) {
      const offer = this.bufferedOffer;
      this.bufferedOffer = null;
      await this.handleSignal(offer);
    }
  }

  private onIceState(state: RTCIceConnectionState): void {
    if (this.closed) return;
    if (state === "connected" || state === "completed") {
      this.restartAttempts = 0;
      this.terminalFailureSent = false;
      this.opts.events.onConnectionState("connected");
    } else if (state === "disconnected") {
      this.opts.events.onConnectionState("reconnecting");
      this.scheduleRestart();
    } else if (state === "failed") {
      this.opts.events.onConnectionState("reconnecting");
      this.scheduleRestart(true);
    } else if (state === "checking") {
      this.opts.events.onConnectionState("connecting");
    }
  }

  /** Caller re-offers with ICE restart; callee asks via 'ready'. */
  private scheduleRestart(immediate = false): void {
    if (this.closed || this.restartTimer) return;
    if (this.restartAttempts >= 3) {
      // Terminal (M6): restarts are exhausted. Report "failed" once;
      // the provider ends the call instead of leaving a dead
      // in-call screen up forever.
      if (!this.terminalFailureSent) {
        this.terminalFailureSent = true;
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
        }
      },
      immediate ? 500 : 3_000,
    );
  }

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
  }

  private async handleSignal(msg: SignalMessage): Promise<void> {
    if (this.closed) return;
    switch (msg.kind) {
      case "ready": {
        // Peer (re)joined: re-send what they may have missed, or
        // restart ICE if they are asking because media dropped.
        if (this.opts.isCaller && this.pc) {
          const ice = this.pc.iceConnectionState;
          if (this.answered && (ice === "disconnected" || ice === "failed")) {
            this.restartAttempts++;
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

  /** My mic stream (for call recording, migration 0085), if open. */
  getLocalStream(): MediaStream | null {
    return this.localStream;
  }

  /** The remote voice stream (for call recording); tracks arrive
   * with ontrack, so check getAudioTracks().length before use. */
  getRemoteStream(): MediaStream {
    return this.remoteStream;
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
    try {
      this.pc?.close();
    } catch {
      // Already closed.
    }
    this.pc = null;
    for (const track of this.localStream?.getTracks() ?? []) track.stop();
    this.localStream = null;
    for (const track of this.remoteStream.getTracks()) track.stop();
    if (this.channel) void supabase.removeChannel(this.channel);
    this.channel = null;
    this.opts.events.onConnectionState("closed");
  }
}
