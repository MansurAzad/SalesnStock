import { describe, expect, it } from "vitest";
import {
  CALL_RING_TIMEOUT_MS,
  DEFAULT_ICE_SERVERS,
  callChannelName,
  callKindLabelBn,
  incomingCallLabelBn,
  normalizeCallKind,
  callDurationSeconds,
  callResultLabel,
  callScreenFor,
  formatCallDuration,
  iceServersFromEnv,
  isRingExpired,
  isTerminalCallStatus,
  otherPartyId,
  parseSignalMessage,
  ringRemainingMs,
  shapeIceServers,
  shouldShowIncoming,
  type ChatCall,
} from "@/lib/chat-call";
import {
  OPEN_CALL_TTL_MS,
  consumeOpenCall,
  isOpenCallFresh,
  parseOpenCallMessage,
  parseOpenCallSearch,
  queueOpenCall,
} from "@/lib/open-call";
import { buildCallPushPayload } from "@/lib/push-content";
import { listPreview, messagePreview, type ChatMessage } from "@/lib/chat";

const ME = "user-me";
const OTHER = "user-other";
const T0 = Date.parse("2026-12-12T00:00:00Z");

function call(overrides: Partial<ChatCall> = {}): ChatCall {
  return {
    id: "call-1",
    conversation_id: "conv-1",
    caller_id: OTHER,
    callee_id: ME,
    status: "ringing",
    kind: "audio",
    started_at: new Date(T0).toISOString(),
    answered_at: null,
    ended_at: null,
    created_at: new Date(T0).toISOString(),
    ...overrides,
  };
}

describe("call state machine (UI mirror of migration 0082)", () => {
  it("maps status + side to the right screen", () => {
    expect(callScreenFor(call(), ME)).toBe("incoming");
    expect(callScreenFor(call({ caller_id: ME, callee_id: OTHER }), ME)).toBe("outgoing");
    expect(callScreenFor(call({ status: "accepted" }), ME)).toBe("in-call");
    for (const status of ["declined", "ended", "missed", "cancelled", "busy"] as const) {
      expect(callScreenFor(call({ status }), ME)).toBe("finished");
      expect(isTerminalCallStatus(status)).toBe(true);
    }
    expect(isTerminalCallStatus("ringing")).toBe(false);
    expect(isTerminalCallStatus("accepted")).toBe(false);
  });

  it("a third party gets no screen and no other-party id", () => {
    expect(callScreenFor(call(), "stranger")).toBeNull();
    expect(otherPartyId(call(), "stranger")).toBeNull();
    expect(otherPartyId(call(), ME)).toBe(OTHER);
    expect(otherPartyId(call(), OTHER)).toBe(ME);
  });

  it("result labels are plain Bangla from my point of view", () => {
    expect(callResultLabel(call({ status: "missed" }), ME)).toBe("মিসড কল");
    expect(callResultLabel(call({ status: "missed", caller_id: ME, callee_id: OTHER }), ME)).toBe(
      "কল ধরা হয়নি",
    );
    expect(
      callResultLabel(call({ status: "busy", caller_id: ME, callee_id: OTHER }), ME),
    ).toContain("ব্যস্ত");
    expect(
      callResultLabel(
        call({
          status: "ended",
          answered_at: new Date(T0).toISOString(),
          ended_at: new Date(T0 + 65_000).toISOString(),
        }),
        ME,
      ),
    ).toBe("কল শেষ • 1:05");
  });

  it("ring expires at the timeout; remaining time counts down", () => {
    expect(isRingExpired(call(), T0 + CALL_RING_TIMEOUT_MS - 1)).toBe(false);
    expect(isRingExpired(call(), T0 + CALL_RING_TIMEOUT_MS)).toBe(true);
    expect(isRingExpired(call({ status: "accepted" }), T0 + 10 * CALL_RING_TIMEOUT_MS)).toBe(false);
    expect(ringRemainingMs(call(), T0 + 5_000)).toBe(CALL_RING_TIMEOUT_MS - 5_000);
    expect(ringRemainingMs(call(), T0 + CALL_RING_TIMEOUT_MS + 5_000)).toBe(0);
  });

  it("incoming screen only for a fresh ring addressed to me, not mid-call", () => {
    expect(shouldShowIncoming(call(), ME, null, T0 + 1_000)).toBe(true);
    expect(shouldShowIncoming(call(), OTHER, null, T0 + 1_000)).toBe(false);
    expect(shouldShowIncoming(call({ status: "accepted" }), ME, null, T0)).toBe(false);
    expect(shouldShowIncoming(call(), ME, null, T0 + CALL_RING_TIMEOUT_MS)).toBe(false);
    expect(shouldShowIncoming(call(), ME, "another-call", T0 + 1_000)).toBe(false);
    expect(shouldShowIncoming(call(), ME, "call-1", T0 + 1_000)).toBe(true);
  });

  it("duration + formatting", () => {
    expect(formatCallDuration(0)).toBe("0:00");
    expect(formatCallDuration(65)).toBe("1:05");
    expect(formatCallDuration(3723)).toBe("1:02:03");
    expect(
      callDurationSeconds(
        { answered_at: new Date(T0).toISOString(), ended_at: new Date(T0 + 9_500).toISOString() },
        T0,
      ),
    ).toBe(9);
    expect(callDurationSeconds({ answered_at: null, ended_at: null }, T0)).toBeNull();
  });
});

describe("signaling validation", () => {
  const expected = { callId: "call-1", otherUserId: OTHER };

  it("accepts well-formed offer/answer/ice/ready/hangup from the other party", () => {
    expect(
      parseSignalMessage({ kind: "offer", callId: "call-1", from: OTHER, sdp: "v=0..." }, expected),
    ).toMatchObject({ kind: "offer", sdp: "v=0..." });
    expect(
      parseSignalMessage(
        {
          kind: "ice",
          callId: "call-1",
          from: OTHER,
          candidate: "candidate:1 1 udp ...",
          sdpMid: "0",
          sdpMLineIndex: 0,
        },
        expected,
      ),
    ).toMatchObject({ kind: "ice", sdpMLineIndex: 0 });
    expect(parseSignalMessage({ kind: "ready", callId: "call-1", from: OTHER }, expected)).toEqual({
      kind: "ready",
      callId: "call-1",
      from: OTHER,
    });
  });

  it("rejects wrong call, wrong sender, unknown kind and junk shapes", () => {
    expect(
      parseSignalMessage({ kind: "offer", callId: "call-2", from: OTHER, sdp: "x" }, expected),
    ).toBeNull();
    expect(
      parseSignalMessage({ kind: "offer", callId: "call-1", from: ME, sdp: "x" }, expected),
    ).toBeNull();
    expect(
      parseSignalMessage({ kind: "offer", callId: "call-1", from: "stranger", sdp: "x" }, expected),
    ).toBeNull();
    expect(
      parseSignalMessage({ kind: "video", callId: "call-1", from: OTHER }, expected),
    ).toBeNull();
    expect(
      parseSignalMessage({ kind: "offer", callId: "call-1", from: OTHER }, expected),
    ).toBeNull();
    expect(
      parseSignalMessage(
        { kind: "offer", callId: "call-1", from: OTHER, sdp: "x".repeat(100_000) },
        expected,
      ),
    ).toBeNull();
    expect(
      parseSignalMessage({ kind: "ice", callId: "call-1", from: OTHER, candidate: 42 }, expected),
    ).toBeNull();
    expect(parseSignalMessage(null, expected)).toBeNull();
    expect(parseSignalMessage("offer", expected)).toBeNull();
  });

  it("channel name is the private per-call topic", () => {
    expect(callChannelName("abc")).toBe("call:abc");
  });
});

describe("ICE server shaping", () => {
  it("STUN-only fallback for junk / missing config", () => {
    for (const raw of [null, {}, { iceServers: "x" }, { iceServers: [{ urls: "https://evil" }] }]) {
      const servers = shapeIceServers(raw);
      expect(servers).toHaveLength(1);
      expect(JSON.stringify(servers)).toContain("stun:stun.l.google.com");
    }
  });

  it("keeps TURN entries with credentials, drops bad URLs", () => {
    const servers = shapeIceServers({
      iceServers: [
        { urls: ["stun:stun.l.google.com:19302"] },
        { urls: "turn:turn.example.com:3478", username: "u", credential: "c" },
        { urls: ["javascript:alert(1)"] },
      ],
    });
    expect(servers).toHaveLength(2);
    expect(servers[1]).toEqual({
      urls: "turn:turn.example.com:3478",
      username: "u",
      credential: "c",
    });
  });

  it("env builder: no TURN -> STUN only; TURN_URLS parsed", () => {
    expect(iceServersFromEnv({})).toHaveLength(1);
    const servers = iceServersFromEnv({
      TURN_URLS: "turn:a.example.com:3478, turns:a.example.com:5349 https://bad",
      TURN_USERNAME: " user ",
      TURN_CREDENTIAL: " secret ",
    });
    expect(servers).toHaveLength(2);
    expect(servers[1]).toEqual({
      urls: ["turn:a.example.com:3478", "turns:a.example.com:5349"],
      username: "user",
      credential: "secret",
    });
  });
});

describe("incoming-call push payload", () => {
  it("caller name title, Bangla body, per-call tag and deep link", () => {
    const payload = buildCallPushPayload({
      callId: "call-9",
      conversationId: "conv-9",
      callerName: "Rahim Uddin",
    });
    expect(payload).toEqual({
      type: "call",
      title: "Rahim Uddin",
      body: "অডিও কল আসছে…",
      tag: "call-call-9",
      url: "/?call=call-9",
      callId: "call-9",
      conversationId: "conv-9",
    });
  });
});

describe("open-call queue", () => {
  function fakeStorage() {
    const map = new Map<string, string>();
    return {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    };
  }

  it("parses ?call= with answer/decline actions", () => {
    expect(parseOpenCallSearch("?call=c1", 1000)).toEqual({
      callId: "c1",
      action: "open",
      at: 1000,
    });
    expect(parseOpenCallSearch("call=c1&callAction=answer", 5)?.action).toBe("answer");
    expect(parseOpenCallSearch("?call=c1&callAction=decline", 5)?.action).toBe("decline");
    expect(parseOpenCallSearch("?call=c1&callAction=hack", 5)?.action).toBe("open");
    expect(parseOpenCallSearch("?chat=c1", 5)).toBeNull();
    expect(parseOpenCallSearch("", 5)).toBeNull();
  });

  it("parses SW open-call messages and rejects others", () => {
    expect(parseOpenCallMessage({ type: "open-call", callId: "c1", action: "decline" }, 7)).toEqual(
      {
        callId: "c1",
        action: "decline",
        at: 7,
      },
    );
    expect(parseOpenCallMessage({ type: "open-chat", callId: "c1" })).toBeNull();
    expect(parseOpenCallMessage({ type: "open-call", callId: null })).toBeNull();
    expect(parseOpenCallMessage(null)).toBeNull();
  });

  it("round-trips once and drops expired entries", () => {
    const storage = fakeStorage();
    queueOpenCall({ callId: "c1", action: "answer", at: 1000 }, storage);
    expect(consumeOpenCall(storage, 2000)).toEqual({ callId: "c1", action: "answer", at: 1000 });
    expect(consumeOpenCall(storage, 2000)).toBeNull();
    queueOpenCall({ callId: "c2", action: "open", at: 0 }, storage);
    expect(consumeOpenCall(storage, OPEN_CALL_TTL_MS + 1)).toBeNull();
    expect(isOpenCallFresh({ callId: "c", action: "open", at: 0 }, OPEN_CALL_TTL_MS)).toBe(true);
    expect(consumeOpenCall(null)).toBeNull();
  });
});

describe("call-log message preview", () => {
  const log = {
    kind: "call",
    body: "📞 মিসড অডিও কল",
    voice_seconds: null,
    file_name: null,
    deleted_at: null,
  } as unknown as ChatMessage;

  it("list preview shows the Bangla call-log line", () => {
    expect(messagePreview(log)).toBe("📞 মিসড অডিও কল");
    expect(listPreview(log, (s) => s)).toBe("📞 মিসড অডিও কল");
  });
});

describe("call kind (migration 0098 video calls)", () => {
  it("normalizes anything unknown to audio", () => {
    expect(normalizeCallKind("video")).toBe("video");
    expect(normalizeCallKind("audio")).toBe("audio");
    for (const junk of [undefined, null, "", "VIDEO", 42, {}]) {
      expect(normalizeCallKind(junk)).toBe("audio");
    }
  });

  it("Bangla kind + incoming labels", () => {
    expect(callKindLabelBn("video")).toBe("ভিডিও কল");
    expect(callKindLabelBn("audio")).toBe("অডিও কল");
    expect(incomingCallLabelBn("video")).toBe("ভিডিও কল আসছে…");
    expect(incomingCallLabelBn("audio")).toBe("অডিও কল আসছে…");
  });

  it("missed video call result label; audio wording unchanged", () => {
    expect(callResultLabel(call({ status: "missed", kind: "video" }), ME)).toBe("মিসড ভিডিও কল");
    expect(callResultLabel(call({ status: "missed", kind: "audio" }), ME)).toBe("মিসড কল");
    expect(
      callResultLabel(
        call({ status: "missed", kind: "video", caller_id: ME, callee_id: OTHER }),
        ME,
      ),
    ).toBe("কল ধরা হয়নি");
  });

  it("default ICE is STUN-only with several servers (no hardcoded TURN)", () => {
    const urls = DEFAULT_ICE_SERVERS.flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]));
    expect(urls.length).toBeGreaterThanOrEqual(4);
    expect(urls.every((u) => u.startsWith("stun:"))).toBe(true);
    expect(JSON.stringify(DEFAULT_ICE_SERVERS)).not.toContain("turn:");
    expect(DEFAULT_ICE_SERVERS.every((s) => !s.username && !s.credential)).toBe(true);
  });
});

describe("incoming video-call push payload", () => {
  it("video kind rings as ভিডিও কল; omitted kind stays audio", () => {
    const video = buildCallPushPayload({
      callId: "call-10",
      conversationId: "conv-10",
      callerName: "Rahim Uddin",
      kind: "video",
    });
    expect(video.body).toBe("ভিডিও কল আসছে…");
    expect(video.title).toBe("Rahim Uddin");
    expect(video.tag).toBe("call-call-10");
    const junk = buildCallPushPayload({
      callId: "call-11",
      conversationId: "conv-11",
      callerName: "",
      kind: "something-else",
    });
    expect(junk.body).toBe("অডিও কল আসছে…");
    expect(junk.title).toBe("অডিও কল");
  });
});
