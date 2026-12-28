// Video calls (migration 0098) + call-reliability fixes: migration
// contract pins (same style as chat-call-migration.test.ts) and
// wiring pins for the engine/provider behaviour that needs a real
// phone to exercise (watchdog, signaling rejoin, replaceTrack
// camera, PiP UI). The pure kind/label/push logic is covered in
// chat-call.test.ts.
import { describe, expect, it } from "vitest";
import mig0098Raw from "../../drizzle/migrations/0098_video_calls.sql?raw";
import journalRaw from "../../drizzle/migrations/meta/_journal.json?raw";
import engineRaw from "../lib/call-engine.ts?raw";
import providerRaw from "../components/ChatCallProvider.tsx?raw";
import chatViewRaw from "../components/ChatView.tsx?raw";
import pushRouteRaw from "../routes/api/chat-call-push.ts?raw";
import { BACKUP_SCHEMA_VERSION, BACKUP_TABLES } from "@/lib/admin-backup";

const mig = mig0098Raw.toLowerCase();

describe("video calls migration (0098)", () => {
  it("journal idx 98 after 97; backup schema 98, chat_calls already classified", () => {
    const journal = JSON.parse(journalRaw) as { entries: { idx: number; tag: string }[] };
    const at = journal.entries.findIndex((e) => e.idx === 98);
    expect(journal.entries[at]).toMatchObject({ idx: 98, tag: "0098_video_calls" });
    expect(journal.entries[at - 1]).toMatchObject({ idx: 97, tag: "0097_full_accounting" });
    expect(BACKUP_SCHEMA_VERSION).toBe(124);
    expect(BACKUP_TABLES).toContain("chat_calls");
    expect(BACKUP_TABLES).toHaveLength(138);
  });

  it("kind column NOT NULL DEFAULT 'audio' with audio/video CHECK, idempotent", () => {
    expect(mig).toContain("add column if not exists kind text not null default 'audio'");
    expect(mig).toContain("check (kind in ('audio', 'video'))");
    // Legacy live kind column convergence (nullable -> NOT NULL).
    expect(mig).toContain("where kind is null or kind not in ('audio', 'video')");
    expect(mig).toContain("alter column kind set default 'audio'");
    expect(mig).toContain("alter column kind set not null");
    // CHECK re-added by looked-up name so re-runs converge.
    expect(mig).toContain("drop constraint %i");
    expect(mig).toContain("chat_calls_kind_check");
  });

  it("old create_chat_call(uuid) dropped first; new (uuid, text DEFAULT 'audio') only", () => {
    const dropOld = mig.indexOf("drop function if exists public.create_chat_call(uuid);");
    const create = mig.indexOf(
      "create function public.create_chat_call(_conversation uuid, _kind text default 'audio')",
    );
    expect(dropOld).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(dropOld);
    expect(mig).toContain("drop function if exists public.create_chat_call(uuid, text);");
    expect(mig).toContain(
      "grant execute on function public.create_chat_call(uuid, text) to authenticated",
    );
    expect(mig).toContain(
      "revoke all on function public.create_chat_call(uuid, text) from public, anon",
    );
    // No ambiguous surviving overload is allowed by the guard.
    expect(mig).toContain("create_chat_call(uuid, text) is not the only overload");
  });

  it("kind validated and stored on ringing AND busy rows; glare/busy logic kept", () => {
    expect(mig).toContain("v_call_kind not in ('audio', 'video')");
    expect(mig).toContain("raise exception 'unknown call kind'");
    expect(mig).toContain("'busy', v_call_kind");
    expect(mig).toContain("'ringing', v_call_kind");
    expect(mig).toContain("pg_advisory_xact_lock");
    expect(mig).toContain("expire_stale_chat_calls");
    expect(mig).toContain("'direct'");
  });

  it("call-log helper labels video calls, audio wording unchanged", () => {
    expect(mig0098Raw).toContain("ভিডিও কল");
    expect(mig0098Raw).toContain("মিসড ভিডিও কল");
    expect(mig0098Raw).toContain("ভিডিও কল বাতিল");
    expect(mig0098Raw).toContain("অডিও কল");
    expect(mig).toContain(
      "revoke all on function public.insert_chat_call_log(uuid) from public, anon, authenticated",
    );
  });

  it("guard RAISEs when anything is missing", () => {
    expect(mig).toContain("0098 not applied: chat_calls.kind");
    expect(mig).toContain("0098 not applied: chat_calls kind check");
    expect(mig).toContain("0098 guard:");
  });
});

describe("call engine reliability + video wiring", () => {
  it("ICE config: plain pre-video PeerConnection (PR70 bundle broke mobile connect); TURN env-only", () => {
    expect(engineRaw).toContain("new RTCPeerConnection({ iceServers: this.opts.iceServers })");
    expect(engineRaw).not.toContain('bundlePolicy: "max-bundle"');
    expect(engineRaw).not.toContain("iceCandidatePoolSize");
    expect(engineRaw).not.toContain("turn:");
    // 'ready' must never restart ICE while still checking.
    expect(engineRaw).not.toContain('ice === "failed" || ice === "checking"');
  });

  it("connect watchdog forces ICE restart, then terminal failed", () => {
    expect(engineRaw).toContain("CALL_CONNECT_TIMEOUT_MS = 60_000");
    expect(engineRaw).toContain("armWatchdog");
    expect(engineRaw).toContain("connect watchdog fired");
    expect(engineRaw).toContain("MAX_RESTART_ATTEMPTS = 3");
    expect(engineRaw).toContain('onConnectionState("failed")');
  });

  it("signaling rejoin with backoff + ready resend, removeChannel awaited", () => {
    expect(engineRaw).toContain("SIGNALING_REJOIN_DELAYS_MS");
    expect(engineRaw).toContain("scheduleRejoin");
    expect(engineRaw).toContain("signaling channel dropped");
    // Rejoin keeps the same private/public flavour as the peer.
    expect(engineRaw).toContain("channelPrivate");
  });

  it("restartAttempts incremented in exactly one place (no double count)", () => {
    const increments = engineRaw.match(/restartAttempts\+\+/g) ?? [];
    expect(increments).toHaveLength(1);
  });

  it("video m-line always negotiated; camera via replaceTrack, no renegotiation", () => {
    expect(engineRaw).toContain('addTransceiver("video", { direction: "sendrecv" })');
    expect(engineRaw).toContain("replaceTrack");
    expect(engineRaw).toContain("setCameraOn");
    expect(engineRaw).toContain("switchCamera");
    expect(engineRaw).toContain("facingMode");
    expect(engineRaw).toContain("maxBitrate = 800_000");
    // Remote video separate from remote audio; mute/unmute surfaced.
    expect(engineRaw).toContain("remoteVideoStream");
    expect(engineRaw).toContain("onRemoteVideoStream");
    expect(engineRaw).toContain("track.onmute");
    expect(engineRaw).toContain("track.onunmute");
  });

  it("video negotiates like audio; camera joins after connect (2026-12-15 fix)", () => {
    // Live symptom: audio connected, video never did. The only
    // negotiation difference was a live camera track attached at
    // offer/answer time, so prepare always negotiates mic-only and
    // pendingVideo turns the camera on in onConnected.
    expect(engineRaw).toContain("pendingVideo");
    expect(engineRaw).toContain("this.prepareMediaOnce(false)");
    expect(engineRaw).toContain("Never attach a camera track before negotiation connects");
    expect(engineRaw).not.toContain("addTransceiver(this.cameraTrack");
    expect(engineRaw).toContain("preferVp8");
  });

  it("camera denied falls back to audio-only and reports the error", () => {
    expect(engineRaw).toContain("onCameraError");
    expect(engineRaw).toContain("cameraErrorLabel");
    expect(engineRaw).toContain("ক্যামেরার অনুমতি দেওয়া হয়নি");
  });
});

describe("video call UI wiring", () => {
  it("chat header has a video button beside audio", () => {
    expect(chatViewRaw).toContain('t("Video call")');
    expect(chatViewRaw).toContain('t("Audio call")');
    expect(chatViewRaw).toContain('"video"');
  });

  it("provider: fullscreen remote, PiP, camera/switch controls, wake lock", () => {
    expect(providerRaw).toContain("object-cover");
    expect(providerRaw).toContain("pipVideoRef");
    expect(providerRaw).toContain("toggleCamera");
    expect(providerRaw).toContain("switchCamera");
    expect(providerRaw).toContain("wakeLock");
    expect(providerRaw).toContain("playsInline");
  });

  it("incoming video offers video + audio-only answer; recording notice kept", () => {
    expect(providerRaw).toContain("ভিডিওতে উত্তর");
    expect(providerRaw).toContain("অডিওতে উত্তর");
    expect(providerRaw).toContain("incomingCallLabelBn");
    expect(providerRaw).toContain("কল রেকর্ড হচ্ছে");
    expect(providerRaw).toContain("এই কল রেকর্ড করা হবে");
  });

  it("push route selects kind with pre-migration fallback", () => {
    expect(pushRouteRaw).toContain("started_at, kind");
    expect(pushRouteRaw).toContain('kind: "audio"');
    expect(pushRouteRaw).toContain("ভিডিও কল");
  });
});
